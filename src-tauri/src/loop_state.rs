//! Pure day logic for the v2 loop (design-v2.md, "Definitions") plus the
//! persisted loop settings (`loop_settings.json` in the app data dir).
//!
//! Definitions: a round is a stored run with `run_completed != Some(false)`;
//! unknown durations count as 60 000 ms; demo sessions are ignored; the game
//! day is local 04:00 rollover by round END time; a day counts at >= 60 000
//! ms total. The shared fixture `test/fixtures/loop-days.json` pins this.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use chrono::{DateTime, NaiveDateTime};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::model::{AppData, Session, Task};
use crate::storage;
use crate::AppState;

pub const LOOP_SETTINGS_FILE: &str = "loop_settings.json";
pub const UNKNOWN_DURATION_MS: i64 = 60_000;
pub const COUNTED_DAY_MS: i64 = 60_000;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

fn default_true() -> bool {
    true
}
fn default_target_minutes() -> u32 {
    3
}
fn default_weekly_goal() -> u32 {
    4
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopSettings {
    #[serde(default = "default_true")]
    pub cue_enabled: bool,
    #[serde(default = "default_target_minutes")]
    pub target_minutes: u32,
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    #[serde(default = "default_weekly_goal")]
    pub weekly_goal: u32,
    #[serde(default)]
    pub aimpro_path: Option<String>,
    /// Game day of the last BEFORE prompt (entry/riot sources), if any.
    #[serde(default)]
    pub asked_before: Option<String>,
    /// Game day of the last AFTER prompt (game exited, day not counted).
    #[serde(default)]
    pub asked_after: Option<String>,
    /// Game day of the last "open VALORANT?" offer after training.
    #[serde(default)]
    pub asked_play: Option<String>,
}

impl Default for LoopSettings {
    fn default() -> Self {
        Self {
            cue_enabled: true,
            target_minutes: default_target_minutes(),
            sound_enabled: true,
            weekly_goal: default_weekly_goal(),
            aimpro_path: None,
            asked_before: None,
            asked_after: None,
            asked_play: None,
        }
    }
}

impl LoopSettings {
    /// Ranges from the spec: target 1..15 minutes, weekly goal 2..6.
    pub fn normalized(&mut self) {
        self.target_minutes = self.target_minutes.clamp(1, 15);
        self.weekly_goal = self.weekly_goal.clamp(2, 6);
        if let Some(p) = &self.aimpro_path {
            let trimmed = p.trim();
            self.aimpro_path = if trimmed.is_empty() { None } else { Some(trimmed.to_string()) };
        }
    }

    pub fn target_ms(&self) -> i64 {
        i64::from(self.target_minutes.clamp(1, 15)) * 60_000
    }
}

/// Tolerant read: missing or corrupt file yields defaults. A corrupt file is
/// NEVER overwritten by a read — only an explicit save writes it.
pub fn load_loop_settings_at(dir: &Path) -> LoopSettings {
    let text = match std::fs::read_to_string(dir.join(LOOP_SETTINGS_FILE)) {
        Ok(t) => t,
        Err(_) => return LoopSettings::default(),
    };
    match serde_json::from_str::<LoopSettings>(&text) {
        Ok(mut s) => {
            s.normalized();
            s
        }
        Err(_) => LoopSettings::default(),
    }
}

/// Atomic write (via `storage::atomic_write`).
pub fn save_loop_settings_at(dir: &Path, settings: &LoopSettings) -> Result<(), String> {
    let mut normalized = settings.clone();
    normalized.normalized();
    let bytes = serde_json::to_vec_pretty(&normalized)
        .map_err(|e| crate::errors::err_d("json_serialize_failed", e))?;
    storage::atomic_write(&dir.join(LOOP_SETTINGS_FILE), &bytes)
}

#[tauri::command]
pub fn get_loop_settings(state: State<'_, AppState>) -> Result<LoopSettings, String> {
    Ok(state.loop_settings.lock().unwrap().clone())
}

#[tauri::command]
pub fn save_loop_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: LoopSettings,
) -> Result<(), String> {
    let mut normalized = settings;
    normalized.normalized();
    let dir = storage::data_dir(&app)?;
    {
        // The window may hold an older copy: what the cue engine learned wins.
        let mut current = state.loop_settings.lock().unwrap();
        normalized.asked_before = current.asked_before.clone();
        normalized.asked_after = current.asked_after.clone();
        normalized.asked_play = current.asked_play.clone();
        normalized.aimpro_path = normalized.aimpro_path.or_else(|| current.aimpro_path.clone());
        save_loop_settings_at(&dir, &normalized)?;
        *current = normalized;
    }
    crate::cue::refresh_status(&app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Day logic (pure)
// ---------------------------------------------------------------------------

/// Demo fingerprint (design-v2): the demo tasks whose sessions carry neither
/// `source_file` nor `datetime`.
pub fn is_demo_session(task: &Task, session: &Session) -> bool {
    let is_demo_task = matches!(
        (task.id.trim(), task.name.trim()),
        ("task_1", "1w2ts Pasu Perfected") | ("task_2", "WALLHACK - VBRClick Easy")
    );
    is_demo_task
        && session.source_file.as_deref().is_none_or(|s| s.trim().is_empty())
        && session.datetime.as_deref().is_none_or(|s| s.trim().is_empty())
}

/// Parses a stored session datetime into a local wall-clock naive time.
/// Stored values are already local `%Y-%m-%dT%H:%M:%S`; RFC3339 values are
/// converted to local time first.
pub fn parse_session_local(datetime: &str) -> Option<NaiveDateTime> {
    let s = datetime.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&chrono::Local).naive_local());
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S%.f"] {
        if let Ok(n) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(n);
        }
    }
    None
}

/// Game day key for a round END (local): the date of `end - 4h`.
pub fn game_day_key_for_end(end_local: NaiveDateTime) -> String {
    (end_local - chrono::Duration::hours(4))
        .date()
        .format("%Y-%m-%d")
        .to_string()
}

/// Game day key containing `now_local`.
pub fn game_day_key(now_local: NaiveDateTime) -> String {
    game_day_key_for_end(now_local)
}

/// One round for the pure computation: `(end local, duration_ms, completed)`.
/// `duration_ms = None` counts as [`UNKNOWN_DURATION_MS`].
pub fn active_ms_by_day(rounds: &[(NaiveDateTime, Option<i64>, bool)]) -> BTreeMap<String, i64> {
    let mut out: BTreeMap<String, i64> = BTreeMap::new();
    for (end, duration_ms, completed) in rounds {
        if !*completed {
            continue;
        }
        let dur = duration_ms.unwrap_or(UNKNOWN_DURATION_MS).max(0);
        *out.entry(game_day_key_for_end(*end)).or_insert(0) += dur;
    }
    out
}

/// `session.datetime` already is the round END (see `session_wall_time` in
/// data_store.rs). Entries with only a date count at local noon, as in the UI.
fn session_round(task: &Task, session: &Session) -> Option<(NaiveDateTime, Option<i64>, bool)> {
    if session.run_completed == Some(false) || is_demo_session(task, session) {
        return None;
    }
    let end = session
        .datetime
        .as_deref()
        .and_then(parse_session_local)
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(session.date.trim(), "%Y-%m-%d")
                .ok()?
                .and_hms_opt(12, 0, 0)
        })?;
    // Zero is a missing value too: a finished round took some time.
    let duration_ms = session
        .fight_time
        .filter(|s| *s > 0.0)
        .map(|s| (s.max(0.0) * 1000.0).round() as i64);
    Some((end, duration_ms, true))
}

/// Active ms per game day over the whole stored data.
pub fn active_ms_by_day_for_data(data: &AppData) -> BTreeMap<String, i64> {
    let mut rounds: Vec<(NaiveDateTime, Option<i64>, bool)> = Vec::new();
    for task in &data.tasks {
        for session in &task.sessions {
            if let Some(r) = session_round(task, session) {
                rounds.push(r);
            }
        }
    }
    active_ms_by_day(&rounds)
}

/// What the cue engine needs from the store, recomputed only when the data
/// revision changes (the engine ticks every 2 s, the data rarely changes).
#[derive(Debug, Default)]
pub struct LoopFacts {
    revision: Option<u64>,
    active_by_day: BTreeMap<String, i64>,
    pub record_ids: HashSet<String>,
    scene_streak: Option<(String, i64)>,
}

pub fn with_facts<R>(state: &AppState, f: impl FnOnce(&LoopFacts) -> R) -> R {
    let mut facts = state.loop_facts.lock().unwrap();
    let revision = state.data.revision();
    if facts.revision != Some(revision) {
        *facts = state.data.read(|data| LoopFacts {
            revision: Some(revision),
            active_by_day: active_ms_by_day_for_data(data),
            record_ids: record_session_ids(data),
            scene_streak: scene_streak(data),
        });
    }
    f(&facts)
}

/// Current game day and its active time.
pub fn active_today(state: &AppState) -> (String, i64) {
    let key = game_day_key(chrono::Local::now().naive_local());
    let ms = with_facts(state, |f| f.active_by_day.get(&key).copied().unwrap_or(0));
    (key, ms)
}

/// Active time in a row on the scene played last, today only.
pub fn scene_streak_today(state: &AppState) -> i64 {
    let key = game_day_key(chrono::Local::now().naive_local());
    with_facts(state, |f| match &f.scene_streak {
        Some((day, ms)) if *day == key => *ms,
        _ => 0,
    })
}

/// `(game day, active ms)` of the rounds in a row on the last scene, within
/// the game day of the last round. Same rule as `src/lib/loop/focus.ts`:
/// scenes without first-shot data still count as a change of scene.
pub fn scene_streak(data: &AppData) -> Option<(String, i64)> {
    let mut rows: Vec<(NaiveDateTime, (String, String), i64)> = Vec::new();
    for task in &data.tasks {
        for session in &task.sessions {
            if let Some((end, duration, _)) = session_round(task, session) {
                rows.push((end, session_identity(task, session), duration.unwrap_or(UNKNOWN_DURATION_MS).max(0)));
            }
        }
    }
    rows.sort_by_key(|r| r.0);
    let (last_end, scene, _) = rows.last()?.clone();
    let day = game_day_key_for_end(last_end);
    let ms = rows
        .iter()
        .rev()
        .take_while(|(end, s, _)| *s == scene && game_day_key_for_end(*end) == day)
        .map(|(_, _, ms)| ms)
        .sum();
    Some((day, ms))
}

/// A day counts at >= 60 s of active time.
#[cfg(test)]
pub fn day_is_counted(active_ms: i64) -> bool {
    active_ms >= COUNTED_DAY_MS
}

// ---------------------------------------------------------------------------
// Records (design-v2): score above every earlier round of the same
// (trainer, scenarioKey), with at least 3 earlier rounds.
// ---------------------------------------------------------------------------

fn session_identity(task: &Task, session: &Session) -> (String, String) {
    // Same order as `toLoopRounds` in src/lib/loop/index.ts.
    let filled = |s: &Option<String>| {
        s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    };
    let trainer = filled(&session.game).unwrap_or_else(|| "kovaaks".to_string());
    let key = filled(&session.scenario_key)
        .or_else(|| filled(&task.scenario_key))
        .unwrap_or_else(|| task.name.trim().to_string());
    (trainer, key)
}

fn session_end(task: &Task, session: &Session) -> Option<NaiveDateTime> {
    session_round(task, session).map(|(s, _, _)| s)
}

/// Session ids that were records at the time they were played, computed
/// chronologically over the whole store. Used to baseline the cue thread's
/// record detection at startup (historical records must not chime).
pub fn record_session_ids(data: &AppData) -> HashSet<String> {
    let mut rows: Vec<(NaiveDateTime, String, String, f64, String)> = Vec::new();
    for task in &data.tasks {
        for session in &task.sessions {
            if session.run_completed == Some(false) || is_demo_session(task, session) {
                continue;
            }
            let Some(end) = session_end(task, session) else {
                continue;
            };
            let (trainer, key) = session_identity(task, session);
            rows.push((end, trainer, key, session.pb, session.id.clone()));
        }
    }
    rows.sort_by_key(|a| a.0);
    let mut best: std::collections::HashMap<(String, String), (f64, usize)> =
        std::collections::HashMap::new();
    let mut out = HashSet::new();
    for (_, trainer, key, score, id) in rows {
        let entry = best.entry((trainer, key)).or_insert((f64::NEG_INFINITY, 0));
        if entry.1 >= 3 && score > entry.0 {
            out.insert(id);
        }
        if score > entry.0 {
            entry.0 = score;
        }
        entry.1 += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Session, Task};

    fn naive(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S").unwrap()
    }

    #[test]
    fn fixture_loop_days_matches() {
        // Shared fixture: tracker/test/fixtures/loop-days.json
        // (America/Sao_Paulo local wall-clock times).
        let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../test/fixtures/loop-days.json");
        let text = std::fs::read_to_string(&fixture_path).expect("fixture must exist");
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        let rounds: Vec<(NaiveDateTime, Option<i64>, bool)> = v["rounds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                let duration = r["durationMs"].as_i64();
                let end = naive(r["start"].as_str().unwrap())
                    + chrono::Duration::milliseconds(duration.unwrap_or(UNKNOWN_DURATION_MS));
                (end, duration, r["completed"].as_bool().unwrap())
            })
            .collect();
        let got = active_ms_by_day(&rounds);
        let expected: BTreeMap<String, i64> = v["expectedActiveMs"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, val)| (k.clone(), val.as_i64().unwrap()))
            .collect();
        assert_eq!(got, expected);
        let counted: Vec<String> = got
            .iter()
            .filter(|(_, ms)| day_is_counted(**ms))
            .map(|(k, _)| k.clone())
            .collect();
        let expected_counted: Vec<String> = v["expectedCounted"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        assert_eq!(counted, expected_counted);
    }

    #[test]
    fn scene_streak_counts_only_the_last_scene_in_a_row_today() {
        let session = |id: &str, datetime: &str, seconds: f64| Session {
            id: id.into(),
            datetime: Some(datetime.into()),
            fight_time: Some(seconds),
            game: Some("aimpro".into()),
            ..Default::default()
        };
        let task = |key: &str, sessions: Vec<Session>| Task {
            id: key.into(),
            name: key.into(),
            category: String::new(),
            subcategory: String::new(),
            intent_cue: None,
            source: None,
            scenario_key: Some(key.into()),
            sessions,
        };
        let mut data = AppData { active_task_id: None, tasks: vec![], ..Default::default() };
        assert_eq!(scene_streak(&data), None);
        data.tasks = vec![
            task("a", vec![
                session("a0", "2026-12-12T23:00:00", 500.0),
                session("a1", "2026-12-13T20:00:00", 70.0),
                session("a2", "2026-12-13T20:05:00", 40.0),
                session("a3", "2026-12-13T20:06:00", 50.5),
            ]),
            task("b", vec![session("b1", "2026-12-13T20:02:00", 30.0)]),
        ];
        assert_eq!(scene_streak(&data), Some(("2026-12-13".into(), 90_500)), "b in between restarts the count");
        data.tasks.truncate(1);
        assert_eq!(scene_streak(&data), Some(("2026-12-13".into(), 160_500)), "the day before never counts");
    }

    #[test]
    fn settings_roundtrip_clamps_and_corrupt_is_default_not_overwritten() {
        let dir = std::env::temp_dir().join(format!(
            "loop-settings-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(load_loop_settings_at(&dir), LoopSettings::default());

        let mut s = LoopSettings {
            cue_enabled: false,
            target_minutes: 99,
            sound_enabled: false,
            weekly_goal: 0,
            aimpro_path: Some("  C:\\AimPro.exe ".into()),
            asked_before: Some("2026-12-13".into()),
            asked_after: None,
            asked_play: None,
        };
        s.normalized();
        assert_eq!(s.target_minutes, 15);
        assert_eq!(s.weekly_goal, 2);
        assert_eq!(s.aimpro_path.as_deref(), Some(r"C:\AimPro.exe"));
        save_loop_settings_at(&dir, &s).unwrap();
        assert_eq!(load_loop_settings_at(&dir), s);
        assert!(!dir.join("loop_settings.json.tmp").exists());

        // Corrupt file: defaults in memory, file untouched until explicit save.
        std::fs::write(dir.join(LOOP_SETTINGS_FILE), "{ corrupt").unwrap();
        assert_eq!(load_loop_settings_at(&dir), LoopSettings::default());
        assert_eq!(
            std::fs::read_to_string(dir.join(LOOP_SETTINGS_FILE)).unwrap(),
            "{ corrupt"
        );
        save_loop_settings_at(&dir, &LoopSettings::default()).unwrap();
        assert_eq!(load_loop_settings_at(&dir), LoopSettings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn demo_and_incomplete_sessions_are_excluded_from_active() {
        let demo_task = Task {
            id: "task_1".into(),
            name: "1w2ts Pasu Perfected".into(),
            ..Default::default()
        };
        let demo_session = Session {
            id: "s-demo".into(),
            fight_time: Some(120.0),
            ..Default::default()
        };
        assert!(is_demo_session(&demo_task, &demo_session));
        let real_session = Session {
            id: "s-real".into(),
            source_file: Some("AimPro_1".into()),
            datetime: Some("2026-12-13T12:00:00".into()),
            fight_time: Some(30.0),
            run_completed: Some(true),
            ..Default::default()
        };
        let mut task = demo_task.clone();
        task.id = "task_9".into();
        assert!(!is_demo_session(&task, &real_session));

        let data = AppData {
            tasks: vec![
                Task { id: "task_1".into(), name: "1w2ts Pasu Perfected".into(), sessions: vec![demo_session], ..Default::default() },
                Task {
                    id: "task_9".into(),
                    name: "Real".into(),
                    sessions: vec![
                        real_session,
                        Session {
                            id: "s-inc".into(),
                            source_file: Some("AimPro_2".into()),
                            datetime: Some("2026-12-13T13:00:00".into()),
                            fight_time: Some(90.0),
                            run_completed: Some(false),
                            ..Default::default()
                        },
                    ],
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let got = active_ms_by_day_for_data(&data);
        assert_eq!(got.get("2026-12-13").copied(), Some(30_000));
    }

    #[test]
    fn record_needs_three_earlier_rounds_and_strictly_higher_score() {
        let mk = |id: &str, score: f64, day: u32| Session {
            id: id.into(),
            pb: score,
            game: Some("aimpro".into()),
            scenario_key: Some("scene-1".into()),
            source_file: Some(format!("AimPro_{id}")),
            datetime: Some(format!("2026-12-{day:02}T12:00:00")),
            fight_time: Some(10.0),
            run_completed: Some(true),
            ..Default::default()
        };
        let task = Task {
            id: "t1".into(),
            name: "Scene 1".into(),
            source: Some("aimpro".into()),
            scenario_key: Some("scene-1".into()),
            sessions: vec![mk("a", 100.0, 1), mk("b", 200.0, 2), mk("c", 150.0, 3)],
            ..Default::default()
        };
        let data = AppData { tasks: vec![task], ..Default::default() };
        // Only 'b' itself was a record at its time? No: b had 1 earlier round.
        assert!(record_session_ids(&data).is_empty());
    }
}
