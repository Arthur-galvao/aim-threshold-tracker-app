//! Store and background worker for downloaded match replays.
//!
//! One worker thread polls the demos folder every 20 s, only while VALORANT
//! is closed, and analyzes at most one new file per pass through the
//! `--analyze-replay` child (below-normal priority, no console, 90 s cap).
//! Subjects of other players never leave the local store file.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::match_replay::MatchSummary;
use crate::storage;
use crate::AppState;

pub const MATCHES_FILE: &str = "matches.json";
pub const STORE_VERSION: u32 = 1;
const MAX_MATCHES: usize = 200;
const WORKER_INTERVAL: Duration = Duration::from_secs(20);
const CHILD_TIMEOUT: Duration = Duration::from_secs(90);
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedFile {
    pub file: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub error: String,
}

fn default_version() -> u32 {
    STORE_VERSION
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchStore {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub my_subjects: Vec<String>,
    #[serde(default)]
    pub matches: Vec<MatchSummary>,
    #[serde(default)]
    pub failed: Vec<FailedFile>,
}

impl Default for MatchStore {
    fn default() -> Self {
        Self {
            version: STORE_VERSION,
            my_subjects: Vec::new(),
            matches: Vec::new(),
            failed: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchPlayerView {
    pub agent: String,
    pub team: u8,
    pub kills: u32,
    pub deaths: u32,
    pub first_shots: u32,
    pub first_hits: u32,
    pub steady: u32,
    pub follow_shots: u32,
    pub follow_hits: u32,
    pub late_fix: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchView {
    pub id: String,
    pub played_at_ms: i64,
    pub map: String,
    pub build: String,
    pub rounds: u32,
    pub players: Vec<MatchPlayerView>,
    pub me: Option<usize>,
}

fn sort_newest(matches: &mut [MatchSummary]) {
    matches.sort_by(|a, b| {
        b.played_at_ms
            .cmp(&a.played_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
}

pub fn store_path(dir: &Path) -> PathBuf {
    dir.join(MATCHES_FILE)
}

/// Loads the store; an unreadable one is renamed to `matches.json.bad`
/// (never deleted) and replaced with an empty store.
pub fn load_store_at(dir: &Path) -> MatchStore {
    let path = store_path(dir);
    match std::fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<MatchStore>(&text) {
            Ok(store) if store.version == STORE_VERSION => store,
            _ => {
                quarantine_bad(&path);
                MatchStore::default()
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => MatchStore::default(),
        Err(_) => {
            quarantine_bad(&path);
            MatchStore::default()
        }
    }
}

fn quarantine_bad(path: &Path) {
    let bad = path.with_file_name("matches.json.bad");
    if std::fs::rename(path, &bad).is_err() && path.exists() {
        let _ = std::fs::copy(path, &bad);
    }
}

pub fn save_store_at(dir: &Path, store: &MatchStore) -> Result<(), String> {
    let mut to_save = store.clone();
    sort_newest(&mut to_save.matches);
    to_save.matches.truncate(MAX_MATCHES);
    let bytes = serde_json::to_vec(&to_save)
        .map_err(|e| crate::errors::err_d("json_serialize_failed", e))?;
    storage::atomic_write(&store_path(dir), &bytes)
}

impl MatchStore {
    /// Newest first; `me` resolves through `mySubjects`.
    pub fn views(&self) -> Vec<MatchView> {
        let mut sorted: Vec<&MatchSummary> = self.matches.iter().collect();
        sorted.sort_by(|a, b| {
            b.played_at_ms
                .cmp(&a.played_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        sorted
            .into_iter()
            .map(|m| {
                let me = m
                    .players
                    .iter()
                    .position(|p| self.my_subjects.iter().any(|s| s == &p.subject));
                MatchView {
                    id: m.id.clone(),
                    played_at_ms: m.played_at_ms,
                    map: m.map.clone(),
                    build: m.build.clone(),
                    rounds: m.rounds,
                    players: m
                        .players
                        .iter()
                        .map(|p| MatchPlayerView {
                            agent: p.agent.clone(),
                            team: p.team,
                            kills: p.kills,
                            deaths: p.deaths,
                            first_shots: p.first_shots,
                            first_hits: p.first_hits,
                            steady: p.steady,
                            follow_shots: p.follow_shots,
                            follow_hits: p.follow_hits,
                            late_fix: p.late_fix,
                        })
                        .collect(),
                    me,
                }
            })
            .collect()
    }

    /// Removes every subject present in the match, then adds the chosen one.
    /// `None` only removes. One choice resolves every stored and future
    /// match containing that account.
    pub fn apply_set_match_player(
        &mut self,
        match_id: &str,
        player_index: Option<usize>,
    ) -> Result<(), String> {
        let Some(found) = self.matches.iter().find(|m| m.id == match_id) else {
            return Err("match_not_found".to_string());
        };
        let chosen: Option<String> = match player_index {
            None => None,
            Some(i) => match found.players.get(i) {
                Some(p) => Some(p.subject.clone()),
                None => return Err("invalid_player_index".to_string()),
            },
        };
        let in_match: HashSet<&str> = found.players.iter().map(|p| p.subject.as_str()).collect();
        self.my_subjects.retain(|s| !in_match.contains(s.as_str()));
        if let Some(subject) = chosen {
            self.my_subjects.push(subject);
        }
        Ok(())
    }

    /// Records a fresh summary unless its id is already stored.
    /// Returns true when the store changed.
    pub fn record_match(&mut self, summary: MatchSummary) -> bool {
        if self.matches.iter().any(|m| m.id == summary.id) {
            return false;
        }
        self.matches.push(summary);
        sort_newest(&mut self.matches);
        self.matches.truncate(MAX_MATCHES);
        true
    }
}

// ---------------------------------------------------------------------------
// Candidate selection (pure)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    path: PathBuf,
    file: String,
    size: u64,
    mtime_ms: i64,
}

/// A failed file is retried only when its size or mtime changed, or when the
/// app version differs from the version that recorded the failure.
fn failure_blocks(
    failed: &FailedFile,
    stamp: &FileStamp,
    known_version: Option<&str>,
    app_version: &str,
) -> bool {
    failed.file == stamp.file
        && failed.size == stamp.size
        && failed.mtime_ms == stamp.mtime_ms
        && known_version == Some(app_version)
}

fn pick_candidate(
    prev: &HashMap<PathBuf, (u64, i64)>,
    current: &[FileStamp],
    stored_ids: &HashSet<String>,
    store: &MatchStore,
    known_versions: &HashMap<String, String>,
    app_version: &str,
) -> Option<FileStamp> {
    let mut best: Option<&FileStamp> = None;
    for stamp in current {
        let unchanged = prev
            .get(&stamp.path)
            .is_some_and(|&(size, mtime)| size == stamp.size && mtime == stamp.mtime_ms);
        if !unchanged {
            continue;
        }
        let stem = stamp
            .path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        if stored_ids.contains(&stem) {
            continue;
        }
        let blocked = store.failed.iter().any(|f| {
            failure_blocks(
                f,
                stamp,
                known_versions.get(&stamp.file).map(String::as_str),
                app_version,
            )
        });
        if blocked {
            continue;
        }
        let newer = match best {
            None => true,
            Some(b) => (stamp.mtime_ms, &stamp.path) > (b.mtime_ms, &b.path),
        };
        if newer {
            best = Some(stamp);
        }
    }
    best.cloned()
}

/// Files already read since the app opened. A renamed replay, or one older than
/// the `MAX_MATCHES` kept, never shows up in the store under its file name and
/// would otherwise be read again on every pass.
type ReadFiles = HashSet<(PathBuf, u64, i64)>;

fn unread(current: &[FileStamp], read: &ReadFiles) -> Vec<FileStamp> {
    current
        .iter()
        .filter(|s| !read.contains(&(s.path.clone(), s.size, s.mtime_ms)))
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// Folders and the child
// ---------------------------------------------------------------------------

/// `%LOCALAPPDATA%\VALORANT\Saved\Demos`, override env `VALORANT_DEMOS_DIR`.
pub fn demos_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("VALORANT_DEMOS_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(dirs::data_local_dir)
        .unwrap_or_else(|| PathBuf::from("AppData").join("Local"));
    local.join("VALORANT").join("Saved").join("Demos")
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn run_child(path: &Path) -> Result<MatchSummary, String> {
    let exe = std::env::current_exe().map_err(|_| "child_failed".to_string())?;
    let mut command = std::process::Command::new(exe);
    command
        .args(["--analyze-replay", &path.to_string_lossy()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|_| "child_failed".to_string())?;
    set_below_normal(&child);
    let deadline = Instant::now() + CHILD_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("timeout".to_string());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(_) => return Err("child_failed".to_string()),
        }
    };
    let _ = status;
    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut out);
    }
    let line = out.lines().next().unwrap_or_default();
    let value: serde_json::Value =
        serde_json::from_str(line).map_err(|_| "child_failed".to_string())?;
    if let Some(ok) = value.get("ok") {
        return serde_json::from_value(ok.clone()).map_err(|_| "child_failed".to_string());
    }
    match value.get("error").and_then(|e| e.as_str()) {
        Some(code) if !code.contains('\n') => Err(code.to_string()),
        _ => Err("child_failed".to_string()),
    }
}

#[cfg(windows)]
fn set_below_normal(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS, PROCESS_SET_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_SET_INFORMATION, 0, child.id());
        if !handle.is_null() {
            let _ = SetPriorityClass(handle, BELOW_NORMAL_PRIORITY_CLASS);
            let _ = CloseHandle(handle);
        }
        let _ = child.as_raw_handle();
    }
}

#[cfg(not(windows))]
fn set_below_normal(_child: &std::process::Child) {}

// ---------------------------------------------------------------------------
// Worker thread
// ---------------------------------------------------------------------------

pub fn spawn_worker(app: AppHandle) {
    std::thread::Builder::new()
        .name("match-reader".into())
        .spawn(move || {
            let mut prev: HashMap<PathBuf, (u64, i64)> = HashMap::new();
            let mut known_versions: HashMap<String, String> = HashMap::new();
            let mut read = ReadFiles::new();
            loop {
                std::thread::sleep(WORKER_INTERVAL);
                tick(&app, &mut prev, &mut known_versions, &mut read);
            }
        })
        .ok();
}

fn tick(
    app: &AppHandle,
    prev: &mut HashMap<PathBuf, (u64, i64)>,
    known_versions: &mut HashMap<String, String>,
    read: &mut ReadFiles,
) {
    if crate::cue::snapshot_processes().valorant_running {
        return;
    }
    let dir = demos_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut current: Vec<FileStamp> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("vrf"))
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        current.push(FileStamp {
            file: path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            size: meta.len(),
            mtime_ms: mtime_ms(&meta),
            path,
        });
    }

    let (store_snapshot, stored_ids) = {
        let state: State<AppState> = app.state();
        let store = state.match_store.lock().unwrap().clone();
        let ids: HashSet<String> = store.matches.iter().map(|m| m.id.clone()).collect();
        (store, ids)
    };
    let candidate = pick_candidate(
        prev,
        &unread(&current, read),
        &stored_ids,
        &store_snapshot,
        known_versions,
        APP_VERSION,
    );
    *prev = current
        .iter()
        .map(|s| (s.path.clone(), (s.size, s.mtime_ms)))
        .collect();

    let Some(candidate) = candidate else {
        return;
    };
    if crate::cue::snapshot_processes().valorant_running {
        return;
    }
    let Ok(data_dir) = storage::data_dir(app) else {
        return;
    };

    let result = run_child(&candidate.path);
    if result.is_ok() {
        read.insert((
            candidate.path.clone(),
            candidate.size,
            candidate.mtime_ms,
        ));
    }

    let changed = {
        let state: State<AppState> = app.state();
        let mut store = state.match_store.lock().unwrap();
        let changed = match &result {
            Ok(summary) => {
                let added = store.record_match(summary.clone());
                let had_failure = has_failure(&store, &candidate.file);
                if had_failure {
                    store.failed.retain(|f| f.file != candidate.file);
                    known_versions.remove(&candidate.file);
                }
                added || had_failure
            }
            Err(code) => {
                upsert_failure(&mut store, &candidate, code);
                known_versions.insert(candidate.file.clone(), APP_VERSION.to_string());
                true
            }
        };
        if changed {
            if let Err(e) = save_store_at(&data_dir, &store) {
                eprintln!("[match] store save failed: {e}");
            }
        }
        changed
    };
    if changed {
        let _ = app.emit("matches_updated", ());
    }
}

fn has_failure(store: &MatchStore, file: &str) -> bool {
    store.failed.iter().any(|f| f.file == file)
}

fn upsert_failure(store: &mut MatchStore, stamp: &FileStamp, error: &str) {
    let entry = FailedFile {
        file: stamp.file.clone(),
        size: stamp.size,
        mtime_ms: stamp.mtime_ms,
        error: error.to_string(),
    };
    match store.failed.iter_mut().find(|f| f.file == stamp.file) {
        Some(existing) => *existing = entry,
        None => store.failed.push(entry),
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_matches(state: State<'_, AppState>) -> Vec<MatchView> {
    state.match_store.lock().unwrap().views()
}

#[tauri::command]
pub fn set_match_player(
    app: AppHandle,
    state: State<'_, AppState>,
    match_id: String,
    player_index: Option<usize>,
) -> Result<(), String> {
    let dir = storage::data_dir(&app)?;
    {
        let mut store = state.match_store.lock().unwrap();
        store.apply_set_match_player(&match_id, player_index)?;
        save_store_at(&dir, &store)?;
    }
    let _ = app.emit("matches_updated", ());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::match_replay::MatchPlayer;

    fn player(subject: &str, team: u8) -> MatchPlayer {
        MatchPlayer {
            subject: subject.into(),
            agent: "Jett".into(),
            team,
            ..Default::default()
        }
    }

    fn summary(id: &str, played_at_ms: i64, subjects: &[&str]) -> MatchSummary {
        MatchSummary {
            id: id.into(),
            played_at_ms,
            map: "Bind".into(),
            build: "test-build".into(),
            rounds: 1,
            players: subjects
                .iter()
                .enumerate()
                .map(|(i, s)| player(s, (i % 2) as u8))
                .collect(),
        }
    }

    fn stamp(file: &str, size: u64, mtime_ms: i64) -> FileStamp {
        FileStamp {
            path: PathBuf::from(file),
            file: file.into(),
            size,
            mtime_ms,
        }
    }

    fn failed(file: &str, size: u64, mtime_ms: i64) -> FailedFile {
        FailedFile {
            file: file.into(),
            size,
            mtime_ms,
            error: "read_failed".into(),
        }
    }

    #[test]
    fn picking_resolves_every_match_with_that_account() {
        let mut store = MatchStore {
            matches: vec![
                summary("m1", 2000, &["alpha", "other1"]),
                summary("m2", 1000, &["other2", "alpha"]),
            ],
            ..Default::default()
        };
        store.apply_set_match_player("m1", Some(0)).unwrap();
        let views = store.views();
        assert_eq!(views[0].me, Some(0));
        assert_eq!(views[1].me, Some(1));
        // Picking someone else in the second match clears the old choice.
        store.apply_set_match_player("m2", Some(0)).unwrap();
        let views = store.views();
        assert_eq!(views[0].me, None);
        assert_eq!(views[1].me, Some(0));
        // Un-picking only removes.
        store.apply_set_match_player("m2", None).unwrap();
        assert!(store.views().iter().all(|v| v.me.is_none()));
        assert!(store.my_subjects.is_empty());
        assert!(store.apply_set_match_player("missing", Some(0)).is_err());
        assert!(store.apply_set_match_player("m1", Some(9)).is_err());
    }

    #[test]
    fn views_hide_subjects_and_sort_newest_first() {
        let mut store = MatchStore {
            my_subjects: vec!["alpha".into()],
            matches: vec![
                summary("m-old", 1000, &["alpha"]),
                summary("m-new", 3000, &["other"]),
            ],
            ..Default::default()
        };
        sort_newest(&mut store.matches);
        let views = store.views();
        assert_eq!(views[0].id, "m-new");
        assert_eq!(views[0].me, None);
        assert_eq!(views[1].me, Some(0));
        let json = serde_json::to_string(&views).unwrap();
        assert!(!json.contains("alpha"), "subjects must not reach the UI");
        assert!(!json.contains("subject"), "view has no subject field");
    }

    #[test]
    fn failed_files_retry_only_on_change_or_new_version() {
        let f = failed("a.vrf", 100, 5000);
        let same = stamp("a.vrf", 100, 5000);
        let bigger = stamp("a.vrf", 101, 5000);
        let touched = stamp("a.vrf", 100, 5001);
        assert!(failure_blocks(&f, &same, Some("1.0.0"), "1.0.0"));
        assert!(!failure_blocks(&f, &bigger, Some("1.0.0"), "1.0.0"));
        assert!(!failure_blocks(&f, &touched, Some("1.0.0"), "1.0.0"));
        assert!(!failure_blocks(&f, &same, Some("1.0.0"), "2.0.0"));
        // Unknown recording version (loaded from disk): one retry is allowed.
        assert!(!failure_blocks(&f, &same, None, "1.0.0"));
    }

    #[test]
    fn a_file_still_being_written_is_not_a_candidate() {
        let store = MatchStore::default();
        let stored: HashSet<String> = HashSet::new();
        let current = vec![stamp("a.vrf", 100, 5000), stamp("b.vrf", 50, 6000)];
        // Nothing seen in the previous pass: nothing is stable yet.
        let prev: HashMap<PathBuf, (u64, i64)> = HashMap::new();
        assert!(pick_candidate(&prev, &current, &stored, &store, &HashMap::new(), "1").is_none());
        // a.vrf unchanged since the last pass, b.vrf still growing.
        let prev: HashMap<PathBuf, (u64, i64)> = HashMap::from([
            (PathBuf::from("a.vrf"), (100, 5000)),
            (PathBuf::from("b.vrf"), (40, 5500)),
        ]);
        let picked = pick_candidate(&prev, &current, &stored, &store, &HashMap::new(), "1")
            .expect("stable file picked");
        assert_eq!(picked.file, "a.vrf");
        // Already-stored and blocked-failed files are skipped for the next one.
        let prev: HashMap<PathBuf, (u64, i64)> = HashMap::from([
            (PathBuf::from("a.vrf"), (100, 5000)),
            (PathBuf::from("b.vrf"), (50, 6000)),
        ]);
        let stored: HashSet<String> = HashSet::from(["a".to_string()]);
        let picked = pick_candidate(&prev, &current, &stored, &store, &HashMap::new(), "1")
            .expect("next stable file picked");
        assert_eq!(picked.file, "b.vrf");
        let stored: HashSet<String> = HashSet::from(["a".to_string(), "b".to_string()]);
        assert!(pick_candidate(&prev, &current, &stored, &store, &HashMap::new(), "1").is_none());
    }

    #[test]
    fn newest_match_wins_when_several_are_ready() {
        let store = MatchStore::default();
        let current = vec![
            stamp("a.vrf", 1, 100),
            stamp("b.vrf", 1, 300),
            stamp("c.vrf", 1, 200),
        ];
        let prev: HashMap<PathBuf, (u64, i64)> = current
            .iter()
            .map(|s| (s.path.clone(), (s.size, s.mtime_ms)))
            .collect();
        let picked = pick_candidate(
            &prev,
            &current,
            &HashSet::new(),
            &store,
            &HashMap::new(),
            "1",
        )
        .expect("newest picked");
        assert_eq!(picked.file, "b.vrf");
    }

    #[test]
    fn a_renamed_replay_is_read_once_until_it_changes() {
        let current = vec![stamp("renamed.vrf", 1, 100)];
        let mut read = ReadFiles::new();
        assert_eq!(unread(&current, &read).len(), 1);
        read.insert((current[0].path.clone(), 1, 100));
        assert!(unread(&current, &read).is_empty());
        assert_eq!(unread(&[stamp("renamed.vrf", 2, 200)], &read).len(), 1);
    }

    #[test]
    fn unreadable_store_is_quarantined_never_deleted() {
        let dir = std::env::temp_dir().join(format!(
            "att-matches-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(store_path(&dir), "{ not json").unwrap();
        let store = load_store_at(&dir);
        assert_eq!(store, MatchStore::default());
        let bad = dir.join("matches.json.bad");
        assert_eq!(std::fs::read_to_string(&bad).unwrap(), "{ not json");
        // Roundtrip through the atomic save.
        let mut store = store;
        assert!(store.record_match(summary("m1", 10, &["alpha"])));
        save_store_at(&dir, &store).unwrap();
        let loaded = load_store_at(&dir);
        assert_eq!(loaded.matches.len(), 1);
        assert_eq!(loaded.matches[0].id, "m1");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duplicate_match_ids_are_not_recorded_twice() {
        let mut store = MatchStore::default();
        assert!(store.record_match(summary("m1", 1, &["alpha"])));
        assert!(!store.record_match(summary("m1", 2, &["alpha"])));
        assert_eq!(store.matches.len(), 1);
    }
}
