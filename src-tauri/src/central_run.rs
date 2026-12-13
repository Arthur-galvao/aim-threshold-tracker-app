//! Reader for `central-aim-run` v1 files (contract in `contrato-run.md`).
//!
//! One JSON file per finished run in `%APPDATA%\CentralAimHub\runs\`
//! (override: env `CENTRAL_AIM_RUNS_DIR`). Dedupe key is the file's `runId`.
//! The tracker's file sens is authoritative: no sens-ledger override and no
//! randomizer roll is triggered by these runs.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::errors::err_d;
use crate::model::{ImportStats, KovaakRun, RunStats};
use crate::AppState;

const SCHEMA: &str = "central-aim-run";
const VERSION: u32 = 1;

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CentralMetrics {
    pub presented: Option<u32>,
    pub clean_hits: Option<u32>,
    pub aim_misses: Option<u32>,
    pub movement_misses: Option<u32>,
    pub timeouts: Option<u32>,
    pub ad_presented: Option<u32>,
    pub ad_clean_hits: Option<u32>,
    pub da_presented: Option<u32>,
    pub da_clean_hits: Option<u32>,
    pub median_reversal_to_shot_ms: Option<f64>,
    pub shots: Option<u32>,
    pub hits: Option<u32>,
    pub overlaps: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CentralSens {
    pub cm360: Option<f64>,
    pub dpi: Option<f64>,
    pub in_game: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CentralEnv {
    pub median_fps: Option<f64>,
    pub p1_fps: Option<f64>,
}

/// Wire format. Field names in the file are camelCase; serde field names are
/// matched case-sensitively, so camelCase fields carry explicit renames via
/// the struct-level rename below. Unknown fields are ignored.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CentralAimRunFile {
    pub schema: Option<String>,
    pub version: Option<u32>,
    pub run_id: Option<String>,
    pub trainer: Option<String>,
    pub scenario_key: Option<String>,
    pub scenario_name: Option<String>,
    pub kind: Option<String>,
    pub mode: Option<String>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub duration_ms: Option<u64>,
    pub completed: Option<bool>,
    pub score: Option<f64>,
    pub metrics: Option<CentralMetrics>,
    pub sens: Option<CentralSens>,
    pub env: Option<CentralEnv>,
}

/// Folder holding central-aim-run files. Env override wins (tests); otherwise
/// `%APPDATA%\CentralAimHub\runs`.
pub fn central_runs_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("CENTRAL_AIM_RUNS_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("CentralAimHub").join("runs");
        }
    }
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("CentralAimHub"))
        .join("runs")
}

/// Ensures the runs folder exists (a missing folder is fine; create it).
pub fn ensure_central_runs_dir() -> PathBuf {
    let dir = central_runs_dir();
    let _ = fs::create_dir_all(&dir);
    dir
}

/// Dedupe key stored as the session `source_file` (namespaced runId).
pub fn central_source_file(run_id: &str) -> String {
    format!("CentralAimRun_{}", run_id.trim())
}

/// Parses one file's content. Returns `None` for anything that is not a
/// v1 `central-aim-run` file (wrong schema/version, missing runId/key/time).
pub fn parse_central_run_str(content: &str) -> Option<KovaakRun> {
    let file: CentralAimRunFile = serde_json::from_str(content).ok()?;
    if file.schema.as_deref() != Some(SCHEMA) || file.version != Some(VERSION) {
        return None;
    }
    let run_id = file.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
    let scenario_key = file
        .scenario_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let trainer = file
        .trainer
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let scenario_name = file
        .scenario_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(scenario_key);
    let datetime = file
        .started_at
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| file.ended_at.as_deref().map(str::trim).filter(|s| !s.is_empty()))?
        .to_string();
    // Missing `completed` defaults to false (excluded from skill) rather than
    // guessing a finished run; the contract always writes the field.
    let completed = file.completed.unwrap_or(false);
    let metrics = file.metrics.unwrap_or_default();
    let sens = file.sens.unwrap_or_default();
    let env = file.env.unwrap_or_default();

    Some(KovaakRun {
        scenario: scenario_name.to_string(),
        score: file.score.unwrap_or(0.0),
        sens: sens.cm360.unwrap_or(0.0),
        fov: 0.0,
        datetime,
        source_file: central_source_file(run_id),
        game: trainer.to_string(),
        stats: RunStats {
            dpi: sens.dpi,
            shots: metrics.shots,
            hits: metrics.hits,
            fight_time: file.duration_ms.map(|ms| ms as f64 / 1000.0),
            avg_fps: env.median_fps,
            presented: metrics.presented,
            clean_hits: metrics.clean_hits,
            aim_misses: metrics.aim_misses,
            movement_misses: metrics.movement_misses,
            timeouts: metrics.timeouts,
            ad_presented: metrics.ad_presented,
            ad_clean_hits: metrics.ad_clean_hits,
            da_presented: metrics.da_presented,
            da_clean_hits: metrics.da_clean_hits,
            median_reversal_to_shot_ms: metrics.median_reversal_to_shot_ms,
            overlaps: metrics.overlaps,
            p1_fps: env.p1_fps,
            in_game_sens: sens.in_game,
            ..Default::default()
        },
        run_mode: file
            .mode
            .as_deref()
            .map(str::trim)
            .filter(|m| matches!(*m, "train" | "test"))
            .map(str::to_string),
        scenario_key: Some(scenario_key.to_string()),
        completed: Some(completed),
        ..Default::default()
    })
}

pub fn parse_central_run_file(path: &Path) -> Option<KovaakRun> {
    let content = fs::read_to_string(path).ok()?;
    parse_central_run_str(&content)
}

/// `.json` files directly inside the central runs folder (never `.tmp`).
pub fn list_central_run_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = match fs::read_dir(dir) {
        Ok(entries) => entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| is_central_run_file(p, dir))
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort();
    files
}

pub fn is_central_run_file(path: &Path, dir: &Path) -> bool {
    let is_json = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("json"))
        .unwrap_or(false);
    if !is_json {
        return false;
    }
    path.parent() == Some(dir)
}

/// True when `path` is a `.json` file in the central runs folder (live watch).
pub fn is_central_run_json(path: &Path) -> bool {
    is_central_run_file(path, &central_runs_dir())
}

/// Boot/manual import: parses every run file in the folder and imports the
/// batch in a single mutation. A missing folder is created and yields 0.
#[tauri::command]
pub fn import_central_runs(app: AppHandle) -> Result<ImportStats, String> {
    let dir = ensure_central_runs_dir();
    let files = list_central_run_files(&dir);
    let total = files.len();

    let mut runs: Vec<KovaakRun> = Vec::with_capacity(total);
    for path in &files {
        if let Some(run) = parse_central_run_file(path) {
            runs.push(run);
        }
    }

    let outcome = crate::data_commands::import_runs(
        &app,
        &runs,
        |session, run| {
            if run.sens > 0.0 && session.sens <= 0.0 {
                session.sens = run.sens;
                true
            } else {
                false
            }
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

fn central_dedupe_key(path: &Path) -> String {
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    format!("central_run_{file_name}")
}

/// Core of the live path, split out so the dedupe/retry semantics are testable
/// without an AppHandle. The key is claimed up front (so two concurrent events
/// for the same file cannot import twice), but released on any failure —
/// unreadable/unparseable file or a failed record — so a later event retries.
/// It is only kept (marked done) after a successful record; a run that is
/// already in the store (`record` returns Ok(false)) also counts as success.
fn process_central_run_with<R>(
    emitted: &Mutex<HashSet<String>>,
    path: &Path,
    record: impl FnOnce(&KovaakRun) -> Result<R, String>,
) -> Result<bool, String>
where
    R: Into<bool>,
{
    let key = central_dedupe_key(path);
    if !emitted.lock().unwrap().insert(key.clone()) {
        return Ok(false);
    }

    let attempt = (|| -> Result<bool, String> {
        let mut parsed: Option<KovaakRun> = None;
        for attempt in 0..4 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            if let Some(run) = parse_central_run_file(path) {
                parsed = Some(run);
                break;
            }
        }
        let run = match parsed {
            Some(r) => r,
            None => return Err(err_d("central_run_unreadable", path.display())),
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

/// Live path used by the watcher: parse (with brief retries for a file still
/// being flushed) and record. Returns Ok(true) when a new run was recorded.
pub fn process_new_central_run_file(app: &AppHandle, path: &Path) -> Result<bool, String> {
    let state: State<AppState> = app.state();
    // No sens-ledger roll: the file's sens is authoritative (see module docs).
    process_central_run_with(&state.emitted, path, |run| {
        crate::data_commands::record_run(app, run).map(|o| o.is_some())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
      "schema": "central-aim-run",
      "version": 1,
      "runId": "11111111-2222-3333-4444-555555555555",
      "trainer": "openvaim",
      "scenarioKey": "strafe-ad-reversal",
      "scenarioName": "A-D reversal, 1 tap",
      "kind": "strafe",
      "mode": "test",
      "startedAt": "2026-12-13T18:00:00Z",
      "endedAt": "2026-12-13T18:01:00Z",
      "durationMs": 60000,
      "completed": true,
      "score": 812.5,
      "metrics": {
        "presented": 40, "cleanHits": 26, "aimMisses": 8, "movementMisses": 4, "timeouts": 2,
        "adPresented": 20, "adCleanHits": 15, "daPresented": 20, "daCleanHits": 11,
        "medianReversalToShotMs": 92.1, "shots": 41, "hits": 29, "overlaps": 6
      },
      "sens": { "cm360": 38.2, "dpi": 800, "inGame": null },
      "env": { "medianFps": 237, "p1Fps": 180 },
      "unknownFutureField": { "x": 1 }
    }"#;

    #[test]
    fn parses_contract_sample() {
        let run = parse_central_run_str(SAMPLE).expect("contract sample must parse");
        assert_eq!(run.scenario, "A-D reversal, 1 tap");
        assert_eq!(run.scenario_key.as_deref(), Some("strafe-ad-reversal"));
        assert_eq!(run.game, "openvaim");
        assert_eq!(run.score, 812.5);
        assert_eq!(run.sens, 38.2);
        assert_eq!(run.datetime, "2026-12-13T18:00:00Z");
        assert_eq!(run.source_file, "CentralAimRun_11111111-2222-3333-4444-555555555555");
        assert_eq!(run.completed, Some(true));
        assert_eq!(run.run_mode.as_deref(), Some("test"));
        assert_eq!(run.stats.presented, Some(40));
        assert_eq!(run.stats.clean_hits, Some(26));
        assert_eq!(run.stats.aim_misses, Some(8));
        assert_eq!(run.stats.movement_misses, Some(4));
        assert_eq!(run.stats.timeouts, Some(2));
        assert_eq!(run.stats.ad_presented, Some(20));
        assert_eq!(run.stats.ad_clean_hits, Some(15));
        assert_eq!(run.stats.da_presented, Some(20));
        assert_eq!(run.stats.da_clean_hits, Some(11));
        assert!((run.stats.median_reversal_to_shot_ms.unwrap() - 92.1).abs() < 1e-9);
        assert_eq!(run.stats.shots, Some(41));
        assert_eq!(run.stats.hits, Some(29));
        assert_eq!(run.stats.overlaps, Some(6));
        assert_eq!(run.stats.dpi, Some(800.0));
        assert_eq!(run.stats.in_game_sens, None, "null stays unknown, never invented");
        assert_eq!(run.stats.avg_fps, Some(237.0));
        assert_eq!(run.stats.p1_fps, Some(180.0));
    }

    #[test]
    fn rejects_wrong_schema_version_and_missing_ids() {
        assert!(parse_central_run_str(&SAMPLE.replace("\"central-aim-run\"", "\"other\"")).is_none());
        assert!(parse_central_run_str(&SAMPLE.replace("\"version\": 1", "\"version\": 2")).is_none());
        assert!(parse_central_run_str(&SAMPLE.replace("11111111-2222-3333-4444-555555555555", "")).is_none());
        assert!(parse_central_run_str("not json").is_none());
        assert!(parse_central_run_str("{}").is_none());
    }

    #[test]
    fn incomplete_and_test_mode_are_stored_distinguishably() {
        let incomplete = SAMPLE.replace("\"completed\": true", "\"completed\": false");
        let run = parse_central_run_str(&incomplete).expect("incomplete run still parses");
        assert_eq!(run.completed, Some(false));
        assert_eq!(run.run_mode.as_deref(), Some("test"));

        let train = SAMPLE.replace("\"mode\": \"test\"", "\"mode\": \"train\"");
        let run = parse_central_run_str(&train).expect("train run parses");
        assert_eq!(run.run_mode.as_deref(), Some("train"));
    }

    #[test]
    fn missing_completed_defaults_to_not_completed() {
        let no_completed = SAMPLE.replace("\"completed\": true,\n", "");
        let run = parse_central_run_str(&no_completed).expect("parses without completed");
        assert_eq!(run.completed, Some(false));
    }

    #[test]
    fn listing_ignores_tmp_and_non_json() {
        let dir = std::env::temp_dir().join(format!("central-runs-list-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.json"), SAMPLE).unwrap();
        fs::write(dir.join("a.json.tmp"), SAMPLE).unwrap();
        fs::write(dir.join("notes.txt"), "x").unwrap();
        let files = list_central_run_files(&dir);
        assert_eq!(files.len(), 1);
        assert!(files[0].ends_with("a.json"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_duration_is_kept() {
        let mut value: serde_json::Value = serde_json::from_str(SAMPLE).unwrap();
        value["durationMs"] = 59_004.into();
        let run = parse_central_run_str(&value.to_string()).unwrap();
        assert_eq!(run.stats.fight_time, Some(59.004));
    }

    #[test]
    fn failed_parse_releases_dedupe_key_so_a_later_event_retries() {
        // Bug3 reproduction: the dedupe key used to be kept even after a
        // failed read/parse, so the run was never retried.
        let dir = std::env::temp_dir().join(format!("central-runs-retry-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("11111111-2222-3333-4444-555555555555.json");
        fs::write(&path, "not json yet").unwrap();

        let emitted: Mutex<HashSet<String>> = Mutex::new(HashSet::new());
        let recorded = std::sync::atomic::AtomicUsize::new(0);
        let record = |_run: &KovaakRun| -> Result<bool, String> {
            recorded.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(true)
        };

        // 1st event: file unreadable -> Err, and the key must be released.
        assert!(process_central_run_with(&emitted, &path, record).is_err());
        assert!(emitted.lock().unwrap().is_empty(), "failed parse must not mark the run done");
        assert_eq!(recorded.load(std::sync::atomic::Ordering::SeqCst), 0);

        // File lands complete; a later event retries and records exactly once.
        fs::write(&path, SAMPLE).unwrap();
        let record = |_run: &KovaakRun| -> Result<bool, String> {
            recorded.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(true)
        };
        assert!(process_central_run_with(&emitted, &path, record).unwrap());
        assert_eq!(recorded.load(std::sync::atomic::Ordering::SeqCst), 1);

        // A concurrent/duplicate event after success must not record again:
        // the (kept) key short-circuits before parsing/recording.
        let record = |_run: &KovaakRun| -> Result<bool, String> {
            recorded.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(true)
        };
        assert!(!process_central_run_with(&emitted, &path, record).unwrap());
        assert_eq!(recorded.load(std::sync::atomic::Ordering::SeqCst), 1, "same run must never be imported twice");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_file_roundtrip_via_temp() {
        let dir = std::env::temp_dir().join(format!("central-runs-parse-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("11111111-2222-3333-4444-555555555555.json");
        fs::write(&path, SAMPLE).unwrap();
        let run = parse_central_run_file(&path).expect("file parses");
        assert_eq!(run.source_file, "CentralAimRun_11111111-2222-3333-4444-555555555555");
        let _ = fs::remove_dir_all(&dir);
    }
}
