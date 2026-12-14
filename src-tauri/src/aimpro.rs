//! Reader for AimPro Desktop replay files (design-v2.md, "AimPro reader").
//!
//! One `*.replay.json` per round in
//! `%LOCALAPPDATA%\AimTrain\Saved\AimTrain\replays\` (override: env
//! `AIMPRO_REPLAYS_DIR`). Read-only. Stored as game `aimpro`, scenario
//! identity `(aimpro, meta.sceneId)`, `source_file = AimPro_<meta.id>`.
//! A file that does not parse is skipped everywhere (never a panic).
//!
//! WARNING (from the spec): `result.movingShotRatio` is the crosshair
//! moving, not the player — it is never used here.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::errors::err_d;
use crate::model::{ImportStats, KovaakRun, RunStats};
use crate::AppState;

// ---------------------------------------------------------------------------
// Wire format (only the fields we need; unknown fields are ignored)
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproMeta {
    pub id: Option<serde_json::Value>,
    pub scene_id: Option<serde_json::Value>,
    pub recorded_at: Option<i64>,
    pub sensitivity: Option<f64>,
    pub tick_rate: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproSceneMeta {
    pub name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproRules {
    pub weapon: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproBuy {
    pub tick: Option<i64>,
    pub item: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproScene {
    pub meta: AimproSceneMeta,
    pub rules: AimproRules,
    pub buys: Vec<AimproBuy>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproResult {
    pub score: Option<f64>,
    pub kills: Option<u32>,
    pub hits: Option<u32>,
    pub shots: Option<u32>,
    pub accuracy: Option<f64>,
    pub duration: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproEvent {
    pub kind: Option<String>,
    pub tick: Option<i64>,
    pub spread_deg: Option<f64>,
    pub hit_actor_id: Option<serde_json::Value>,
    pub hit_part: Option<serde_json::Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AimproReplay {
    pub meta: AimproMeta,
    pub scene: AimproScene,
    /// Buys may live at the top level or inside `scene`; both are read.
    pub buys: Vec<AimproBuy>,
    pub result: AimproResult,
    pub events: Vec<AimproEvent>,
}

/// True for AimPro target ids carried by `hitActorId`/`hitPart` values:
/// present and not null/false/0/"".
fn is_hit_value(v: &Option<serde_json::Value>) -> bool {
    match v {
        None | Some(serde_json::Value::Null) | Some(serde_json::Value::Bool(false)) => false,
        Some(serde_json::Value::Number(n)) => n.as_i64().map(|i| i != 0).unwrap_or(true),
        Some(serde_json::Value::String(s)) => !s.trim().is_empty() && s.trim() != "0",
        Some(_) => true,
    }
}

/// Does a shot event count as a hit?
pub fn event_is_hit(ev: &AimproEvent) -> bool {
    is_hit_value(&ev.hit_actor_id) || is_hit_value(&ev.hit_part)
}

/// Events-based counts, used by the parser and by the ignored real-file
/// test: shots = `kind:"shot"` events, hits = shots that hit, kills =
/// `kind:"kill"` events (absent in some exports, then 0).
#[allow(dead_code)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct EventCounts {
    pub shots: u32,
    pub hits: u32,
    pub kills: u32,
}

#[allow(dead_code)]
pub fn event_counts(events: &[AimproEvent]) -> EventCounts {
    let mut c = EventCounts::default();
    for ev in events {
        match ev.kind.as_deref().map(str::trim) {
            Some("shot") => {
                c.shots += 1;
                if event_is_hit(ev) {
                    c.hits += 1;
                }
            }
            Some("kill") => c.kills += 1,
            _ => {}
        }
    }
    c
}

/// Base spread (deg) for steady checks, by weapon in hand.
pub fn weapon_base_spread_deg(weapon: &str) -> Option<f64> {
    let w = weapon.trim().to_ascii_lowercase();
    if w.contains("vandal") {
        Some(0.25)
    } else if w.contains("phantom") {
        Some(0.2)
    } else if w.contains("guardian") {
        Some(0.1)
    } else {
        None
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FirstShotStats {
    pub first_shots: u32,
    pub first_shot_hits: u32,
    pub first_shots_known: u32,
    pub first_shot_hits_known: u32,
    pub steady_first_shots: u32,
    pub steady_first_shot_hits: u32,
}

/// First shot = first of the round or >0.5 s after the previous shot.
/// Steady = `spreadDeg <= base * 1.1` for the weapon in hand (rules weapon,
/// replaced by the latest buy with `tick <= shot tick`). Weapons without a
/// known base are excluded from the known/steady counts.
pub fn first_shot_stats(
    events: &[AimproEvent],
    initial_weapon: Option<&str>,
    buys: &[AimproBuy],
    tick_rate: f64,
) -> FirstShotStats {
    let rate = if tick_rate > 0.0 { tick_rate } else { 128.0 };
    let first_gap_ticks = rate * 0.5;
    let mut sorted_buys: Vec<&AimproBuy> = buys.iter().collect();
    sorted_buys.sort_by_key(|b| b.tick.unwrap_or(i64::MIN));

    let mut shots: Vec<&AimproEvent> = events
        .iter()
        .filter(|e| e.kind.as_deref().map(str::trim) == Some("shot"))
        .collect();
    shots.sort_by_key(|e| e.tick.unwrap_or(0));

    let mut out = FirstShotStats::default();
    let mut prev_tick: Option<i64> = None;
    for ev in shots {
        let tick = ev.tick.unwrap_or(0);
        let is_first = match prev_tick {
            None => true,
            Some(p) => (tick - p) as f64 > first_gap_ticks,
        };
        prev_tick = Some(tick);
        if !is_first {
            continue;
        }
        let hit = event_is_hit(ev);
        out.first_shots += 1;
        if hit {
            out.first_shot_hits += 1;
        }
        let mut weapon: Option<&str> = initial_weapon;
        for buy in &sorted_buys {
            if buy.tick.unwrap_or(i64::MIN) <= tick {
                if let Some(item) = buy.item.as_deref() {
                    weapon = Some(item);
                }
            }
        }
        let Some(base) = weapon.and_then(weapon_base_spread_deg) else {
            continue;
        };
        out.first_shots_known += 1;
        if hit {
            out.first_shot_hits_known += 1;
        }
        let steady = ev.spread_deg.is_some_and(|s| s <= base * 1.1);
        if steady {
            out.steady_first_shots += 1;
            if hit {
                out.steady_first_shot_hits += 1;
            }
        }
    }
    out
}

fn value_to_string(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// Folder holding AimPro replay files. Env override wins (tests).
pub fn aimpro_replays_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("AIMPRO_REPLAYS_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(dirs::data_local_dir)
        .unwrap_or_else(|| PathBuf::from("AppData").join("Local"));
    local
        .join("AimTrain")
        .join("Saved")
        .join("AimTrain")
        .join("replays")
}

pub fn is_aimpro_replay_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    name.ends_with(".replay.json")
}

pub fn list_aimpro_replay_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = match fs::read_dir(dir) {
        Ok(entries) => entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| is_aimpro_replay_file(p) && p.parent() == Some(dir))
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort();
    files
}

/// Parses one replay document. `None` for anything unusable (invalid file is
/// simply skipped by every caller).
pub fn parse_aimpro_replay_str(content: &str) -> Option<KovaakRun> {
    let file: AimproReplay = serde_json::from_str(content).ok()?;
    replay_to_run(&file)
}

pub fn parse_aimpro_replay_file(path: &Path) -> Option<KovaakRun> {
    let content = fs::read_to_string(path).ok()?;
    parse_aimpro_replay_str(&content)
}

fn replay_to_run(file: &AimproReplay) -> Option<KovaakRun> {
    let id = file.meta.id.as_ref().map(value_to_string).filter(|s| !s.is_empty())?;
    let scene_key = file
        .meta
        .scene_id
        .as_ref()
        .map(value_to_string)
        .filter(|s| !s.is_empty())?;
    let scenario = file
        .scene
        .meta
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(scene_key.as_str())
        .to_string();
    // Round START as a UTC RFC3339 instant — the same shape central runs
    // use, so `session_wall_time` stores the local end time.
    let recorded_at = file.meta.recorded_at?;
    let start = chrono::DateTime::from_timestamp_millis(recorded_at)?;
    let datetime = start.format("%Y-%m-%dT%H:%M:%SZ").to_string();

    let buys: &[AimproBuy] = if !file.scene.buys.is_empty() {
        &file.scene.buys
    } else {
        &file.buys
    };
    let fs = first_shot_stats(
        &file.events,
        file.scene.rules.weapon.as_deref(),
        buys,
        file.meta.tick_rate.unwrap_or(128.0),
    );
    let result = &file.result;
    // Session.accuracy is on the 0..1 scale (see parser.rs); AimPro reports 0..100.
    let accuracy = result
        .accuracy
        .map(|a| a / 100.0)
        .or_else(|| match (result.shots, result.hits) {
            (Some(s), Some(h)) if s > 0 => Some(f64::from(h) / f64::from(s)),
            _ => None,
        });

    Some(KovaakRun {
        scenario,
        score: result.score.unwrap_or(0.0),
        sens: 0.0,
        fov: 0.0,
        datetime,
        source_file: format!("AimPro_{id}"),
        game: "aimpro".to_string(),
        stats: RunStats {
            shots: result.shots,
            hits: result.hits,
            kills: result.kills,
            accuracy,
            fight_time: result.duration,
            in_game_sens: file.meta.sensitivity,
            first_shots: Some(fs.first_shots),
            first_shot_hits: Some(fs.first_shot_hits),
            first_shots_known: Some(fs.first_shots_known),
            first_shot_hits_known: Some(fs.first_shot_hits_known),
            steady_first_shots: Some(fs.steady_first_shots),
            steady_first_shot_hits: Some(fs.steady_first_shot_hits),
            ..Default::default()
        },
        scenario_key: Some(scene_key),
        completed: Some(true),
        ..Default::default()
    })
}

/// Boot/manual import: parses every replay in the folder and imports the
/// batch in a single mutation. A missing folder yields 0 (the live watcher
/// picks the folder up later). Invalid files are skipped.
#[tauri::command]
pub fn import_aimpro_runs(app: AppHandle) -> Result<ImportStats, String> {
    let dir = aimpro_replays_dir();
    let files = list_aimpro_replay_files(&dir);
    let total = files.len();
    // `<meta.id>.replay.json`: rounds already stored need no parsing at boot.
    let stored: HashSet<String> = app.state::<AppState>().data.read(|data| {
        data.tasks
            .iter()
            .flat_map(|t| &t.sessions)
            .filter(|s| s.first_shots.is_some())
            .filter_map(|s| s.source_file.clone())
            .collect()
    });
    let is_stored = |path: &Path| {
        path.file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(".replay.json"))
            .is_some_and(|id| stored.contains(&format!("AimPro_{id}")))
    };

    let mut runs: Vec<KovaakRun> = Vec::with_capacity(total);
    for path in files.iter().filter(|p| !is_stored(p)) {
        if let Some(run) = parse_aimpro_replay_file(path) {
            runs.push(run);
        }
    }
    if runs.is_empty() {
        return Ok(ImportStats { total, new: 0, skipped: total });
    }

    let outcome = crate::data_commands::import_runs(
        &app,
        &runs,
        |session, run| {
            // Backfill first-shot fields on already-stored rows.
            let mut changed = false;
            let mut fill = |slot: &mut Option<u32>, value: Option<u32>| {
                if slot.is_none() && value.is_some() {
                    *slot = value;
                    changed = true;
                }
            };
            fill(&mut session.first_shots, run.stats.first_shots);
            fill(&mut session.first_shot_hits, run.stats.first_shot_hits);
            fill(&mut session.first_shots_known, run.stats.first_shots_known);
            fill(&mut session.first_shot_hits_known, run.stats.first_shot_hits_known);
            fill(&mut session.steady_first_shots, run.stats.steady_first_shots);
            fill(&mut session.steady_first_shot_hits, run.stats.steady_first_shot_hits);
            changed
        },
        |_| {},
    )?;

    let stats = ImportStats {
        total,
        new: outcome.new,
        skipped: outcome.skipped,
    };
    let _ = app.emit("import_complete", &stats);
    Ok(stats)
}

fn aimpro_dedupe_key(path: &Path) -> String {
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    format!("aimpro_replay_{file_name}")
}

/// Core of the live path (testable without an AppHandle): claim the dedupe
/// key up front, retry while the file is being written, release the key on
/// any failure so a later event retries. Kept only after a successful
/// record (an already-stored run also counts as success).
fn process_aimpro_with<R>(
    emitted: &Mutex<HashSet<String>>,
    path: &Path,
    parse: impl Fn(&Path) -> Option<KovaakRun>,
    record: impl FnOnce(&KovaakRun) -> Result<R, String>,
) -> Result<bool, String>
where
    R: Into<bool>,
{
    let key = aimpro_dedupe_key(path);
    if !emitted.lock().unwrap().insert(key.clone()) {
        return Ok(false);
    }
    let attempt = (|| -> Result<bool, String> {
        let mut parsed: Option<KovaakRun> = None;
        for attempt in 0..8 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(350));
            }
            if let Some(run) = parse(path) {
                parsed = Some(run);
                break;
            }
        }
        let run = match parsed {
            Some(r) => r,
            None => return Err(err_d("aimpro_replay_unreadable", path.display())),
        };
        Ok(record(&run)?.into())
    })();
    match attempt {
        Ok(done) => Ok(done),
        Err(e) => {
            emitted.lock().unwrap().remove(&key);
            Err(e)
        }
    }
}

/// Live path used by the watcher: parse (with retries for a file still being
/// written) and record exactly once.
pub fn process_new_aimpro_file(app: &AppHandle, path: &Path) -> Result<bool, String> {
    let state: State<AppState> = app.state();
    process_aimpro_with(
        &state.emitted,
        path,
        parse_aimpro_replay_file,
        |run| crate::data_commands::record_run(app, run).map(|o| o.is_some()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
      "meta": { "id": "round-42", "sceneId": "scene-1w2ts", "recordedAt": 1799506800000,
                "sensitivity": 0.35, "tickRate": 128, "unknownMeta": [1,2,3] },
      "scene": {
        "meta": { "name": "1w2ts Pasu" },
        "rules": { "weapon": "Vandal" },
        "extra": { "deep": true }
      },
      "buys": [ { "tick": 300, "item": "Phantom" } ],
      "result": { "score": 850.5, "kills": 12, "hits": 30, "shots": 44, "accuracy": 68.18,
                  "duration": 42.5, "meanKillMs": 310.0, "movingShotRatio": 0.9 },
      "events": [
        { "kind": "spawn", "tick": 0 },
        { "kind": "shot", "tick": 10, "spreadDeg": 0.2, "hitActorId": "t1", "hitPart": "head" },
        { "kind": "shot", "tick": 30, "spreadDeg": 0.9, "hitActorId": null, "hitPart": null },
        { "kind": "kill", "tick": 35 },
        { "kind": "shot", "tick": 200, "spreadDeg": 0.26, "hitActorId": null, "hitPart": null },
        { "kind": "shot", "tick": 400, "spreadDeg": 0.21, "hitActorId": "t2", "hitPart": "body" }
      ],
      "unknownTop": 1
    }"#;

    #[test]
    fn parses_sample_into_aimpro_run() {
        let run = parse_aimpro_replay_str(SAMPLE).expect("sample must parse");
        assert_eq!(run.game, "aimpro");
        assert_eq!(run.scenario, "1w2ts Pasu");
        assert_eq!(run.scenario_key.as_deref(), Some("scene-1w2ts"));
        assert_eq!(run.source_file, "AimPro_round-42");
        assert_eq!(run.completed, Some(true));
        assert_eq!(run.score, 850.5);
        assert_eq!(run.stats.shots, Some(44));
        assert_eq!(run.stats.hits, Some(30));
        assert_eq!(run.stats.kills, Some(12));
        assert_eq!(run.stats.fight_time, Some(42.5));
        assert_eq!(run.stats.in_game_sens, Some(0.35));
        // 68.18% normalized to the Session 0..1 scale.
        assert!((run.stats.accuracy.unwrap() - 0.6818).abs() < 1e-9);
        // recordedAt is a UTC instant (central-run shape).
        let expected = chrono::DateTime::from_timestamp_millis(1_799_506_800_000)
            .unwrap()
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string();
        assert_eq!(run.datetime, expected);
    }

    #[test]
    fn first_shot_stats_follow_gap_buys_and_steady_rules() {
        let file: AimproReplay = serde_json::from_str(SAMPLE).unwrap();
        let fs = first_shot_stats(
            &file.events,
            file.scene.rules.weapon.as_deref(),
            &file.buys,
            128.0,
        );
        // tick10: first (hit, vandal 0.25*.1=0.275 >= 0.20 steady)
        // tick30: 20 ticks later, not first
        // tick200: 170 > 64 first, miss, vandal, 0.26 <= 0.275 steady
        // tick400: 200 > 64 first, hit, phantom after buy@300, 0.21 <= 0.22 steady
        assert_eq!(fs.first_shots, 3);
        assert_eq!(fs.first_shot_hits, 2);
        assert_eq!(fs.first_shots_known, 3);
        assert_eq!(fs.first_shot_hits_known, 2);
        assert_eq!(fs.steady_first_shots, 3);
        assert_eq!(fs.steady_first_shot_hits, 2);
        let c = event_counts(&file.events);
        assert_eq!(c, EventCounts { shots: 4, hits: 2, kills: 1 });
    }

    #[test]
    fn unknown_weapons_are_excluded_from_known_counts() {
        let events: Vec<AimproEvent> = serde_json::from_value(serde_json::json!([
            { "kind": "shot", "tick": 0, "spreadDeg": 0.05, "hitActorId": "a" },
            { "kind": "shot", "tick": 500, "spreadDeg": 0.05, "hitActorId": null }
        ]))
        .unwrap();
        let fs = first_shot_stats(&events, Some("Sheriff"), &[], 128.0);
        assert_eq!(fs.first_shots, 2);
        assert_eq!(fs.first_shot_hits, 1);
        assert_eq!(fs.first_shots_known, 0);
        assert_eq!(fs.steady_first_shots, 0);
        assert_eq!(weapon_base_spread_deg("Guardian"), Some(0.1));
        assert_eq!(weapon_base_spread_deg("knife"), None);
    }

    #[test]
    fn invalid_files_are_skipped_never_panic() {
        assert!(parse_aimpro_replay_str("not json").is_none());
        assert!(parse_aimpro_replay_str("{}").is_none());
        assert!(parse_aimpro_replay_str(r#"{"meta":{"id":1},"result":{}}"#).is_none());
        assert!(parse_aimpro_replay_str(r#"{"meta":{"id":1,"sceneId":"s"},"result":{}}"#).is_none());
        assert!(parse_aimpro_replay_str(r#"{"meta":{"id":1,"sceneId":"s","recordedAt":5},"scene":{"meta":{"name":"x"}},"result":{"score":1},"events":[]}"#).is_some());
    }

    #[test]
    fn listing_only_replay_json_files() {
        let dir = std::env::temp_dir().join(format!("aimpro-list-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.replay.json"), SAMPLE).unwrap();
        fs::write(dir.join("b.json"), SAMPLE).unwrap();
        fs::write(dir.join("c.replay.json.tmp"), SAMPLE).unwrap();
        let files = list_aimpro_replay_files(&dir);
        assert_eq!(files.len(), 1);
        assert!(files[0].ends_with("a.replay.json"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_parse_releases_dedupe_key_so_later_event_retries() {
        let dir = std::env::temp_dir().join(format!("aimpro-retry-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("round.replay.json");
        fs::write(&path, "partial").unwrap();
        let emitted: Mutex<HashSet<String>> = Mutex::new(HashSet::new());
        let recorded = std::sync::atomic::AtomicUsize::new(0);

        assert!(process_aimpro_with(&emitted, &path, parse_aimpro_replay_file, |_r| {
            recorded.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok::<bool, String>(true)
        })
        .is_err());
        assert!(emitted.lock().unwrap().is_empty());
        assert_eq!(recorded.load(std::sync::atomic::Ordering::SeqCst), 0);

        fs::write(&path, SAMPLE).unwrap();
        assert!(process_aimpro_with(&emitted, &path, parse_aimpro_replay_file, |_r| {
            recorded.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok::<bool, String>(true)
        })
        .unwrap());
        // Duplicate event after success must not record again.
        assert!(!process_aimpro_with(&emitted, &path, parse_aimpro_replay_file, |_r| {
            recorded.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok::<bool, String>(true)
        })
        .unwrap());
        assert_eq!(recorded.load(std::sync::atomic::Ordering::SeqCst), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Reads the real AimPro replay folder read-only and asserts that the
    /// events-based counts equal the reported totals for every file.
    #[test]
    #[ignore]
    fn real_replays_match_aimpro_totals() {
        let dir = aimpro_replays_dir();
        let started = std::time::Instant::now();
        let files = list_aimpro_replay_files(&dir);
        let mut mismatches: Vec<String> = Vec::new();
        let mut kind_counts: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
        let mut unreadable = 0usize;
        for path in &files {
            let content = match fs::read_to_string(path) {
                Ok(c) => c,
                Err(_) => {
                    unreadable += 1;
                    continue;
                }
            };
            let file: AimproReplay = match serde_json::from_str(&content) {
                Ok(f) => f,
                Err(_) => {
                    unreadable += 1;
                    continue;
                }
            };
            for ev in &file.events {
                *kind_counts.entry(ev.kind.clone().unwrap_or_default()).or_insert(0) += 1;
            }
            let c = event_counts(&file.events);
            let (rs, rh, rk) = (file.result.shots, file.result.hits, file.result.kills);
            if Some(c.shots) != rs || Some(c.hits) != rh || Some(c.kills) != rk {
                mismatches.push(format!(
                    "{}: events(shots={},hits={},kills={}) != result(shots={:?},hits={:?},kills={:?})",
                    path.display(), c.shots, c.hits, c.kills, rs, rh, rk
                ));
            }
        }
        let elapsed_ms = started.elapsed().as_millis();
        println!(
            "real_replays: files_read={} unreadable={} mismatches={} elapsed_ms={}",
            files.len(), unreadable, mismatches.len(), elapsed_ms
        );
        println!("event kinds: {kind_counts:?}");
        for m in mismatches.iter().take(20) {
            println!("MISMATCH {m}");
        }
        assert!(mismatches.is_empty(), "{} mismatches (see above)", mismatches.len());
        assert!(!files.is_empty(), "no replay files found in {}", dir.display());
    }
}
