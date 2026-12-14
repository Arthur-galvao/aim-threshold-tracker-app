//! Desktop backend for the habit game (design-jogo.md, "App bridge").
//!
//! Owns: the opaque game-settings JSON next to the app data (atomic write,
//! tolerant read), trainer-path detection and launch of openVaim, Windows
//! autostart (per-user Run key, hidden start), the single pending reminder
//! (Rust-side timer, so it fires with the window hidden in the tray) and the
//! "train now" event emitted by the tray item.
//!
//! Launch safety: only a process-name listing (`tasklist`) is inspected;
//! no handles, hooks or memory access to the game.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::storage;
use crate::AppState;

pub const GAME_SETTINGS_FILE: &str = "game_settings.json";
pub const TRAINER_PATH_FILE: &str = "trainer_path.json";

/// Image name that must never be running while the trainer launches.
pub const VALORANT_IMAGE: &str = "VALORANT-Win64-Shipping.exe";
/// Argument the autostart entry passes so the app starts hidden in the tray.
pub const AUTOSTART_HIDDEN_ARG: &str = "--hidden";
/// Argument a desktop shortcut passes for the "Jogar VALORANT" entry point:
/// counted or cue-off opens the game, otherwise the train prompt (source
/// "entry") shows — and the main window is never opened for it.
pub const PLAY_ARG: &str = "--play";
/// Per-user `Run` value name for autostart (no administrator rights needed).
pub const AUTOSTART_VALUE_NAME: &str = "AimThresholdTracker";
const AUTOSTART_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// A reminder scheduled more than this long ago is stale and skipped
/// (e.g. the PC was asleep past the time).
pub const REMINDER_LATE_GRACE_MS: i64 = 2 * 60 * 60 * 1000;
/// Reminder worker wake-up cadence: re-checks cancellation and wall clock.
const REMINDER_POLL_MS: i64 = 60_000;

// ---------------------------------------------------------------------------
// Game settings JSON (next to the app data; opaque to the backend)
// ---------------------------------------------------------------------------

/// Tolerant read: missing or corrupt file yields `Value::Null`.
pub fn load_game_settings_at(dir: &Path) -> Value {
    fs::read_to_string(dir.join(GAME_SETTINGS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null)
}

pub fn save_game_settings_at(dir: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| crate::errors::err_d("json_serialize_failed", e))?;
    storage::atomic_write(&dir.join(GAME_SETTINGS_FILE), &bytes)
}

/// Replaces the settings with the ones from a backup, keeping a copy of the
/// current ones in `backups/` so an import can be undone.
pub fn replace_game_settings_at(dir: &Path, value: &Value) -> Result<(), String> {
    let current = load_game_settings_at(dir);
    if !current.is_null() && current != *value {
        let backups = dir.join("backups");
        fs::create_dir_all(&backups).map_err(|e| crate::errors::err_d("backup_failed", e))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%3f");
        let bytes = serde_json::to_vec_pretty(&current)
            .map_err(|e| crate::errors::err_d("json_serialize_failed", e))?;
        storage::atomic_write(&backups.join(format!("pre-import-game-settings-{stamp}.json")), &bytes)?;
    }
    save_game_settings_at(dir, value)
}

#[tauri::command]
pub fn get_game_settings(app: AppHandle) -> Result<Value, String> {
    let dir = storage::data_dir(&app)?;
    Ok(load_game_settings_at(&dir))
}

#[tauri::command]
pub fn save_game_settings(app: AppHandle, value: Value) -> Result<(), String> {
    let dir = storage::data_dir(&app)?;
    save_game_settings_at(&dir, &value)
}

// ---------------------------------------------------------------------------
// Trainer path: configured value, else detected default
// ---------------------------------------------------------------------------

/// Tolerant read of the configured trainer path (`trainer_path.json` holds a
/// plain JSON string; a `{"path": ...}` object is also accepted).
pub fn load_trainer_path_at(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join(TRAINER_PATH_FILE)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let raw = match &value {
        Value::String(s) => Some(s.as_str()),
        Value::Object(map) => map.get("path").and_then(Value::as_str),
        _ => None,
    }?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// `None` (or blank) removes the stored path.
pub fn save_trainer_path_at(dir: &Path, path: Option<&str>) -> Result<(), String> {
    let path_file = dir.join(TRAINER_PATH_FILE);
    match path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => {
            let bytes = serde_json::to_vec(p)
                .map_err(|e| crate::errors::err_d("json_serialize_failed", e))?;
            storage::atomic_write(&path_file, &bytes)
        }
        None => match fs::remove_file(&path_file) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(crate::errors::err_d("write_failed", e)),
        },
    }
}

/// Base folders used for default detection (injectable for tests).
#[derive(Debug, Clone, Default)]
pub struct TrainerBases {
    pub documents_dir: Option<PathBuf>,
    pub local_appdata: Option<PathBuf>,
    pub program_files: Option<PathBuf>,
    pub program_files_x86: Option<PathBuf>,
}

pub fn default_trainer_bases() -> TrainerBases {
    TrainerBases {
        documents_dir: dirs::document_dir().or_else(|| {
            std::env::var_os("USERPROFILE").map(|u| PathBuf::from(u).join("Documents"))
        }),
        local_appdata: std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        program_files: std::env::var_os("ProgramFiles").map(PathBuf::from),
        program_files_x86: std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
    }
}

/// Default candidates, in priority order: the sibling fork folder first
/// (`<Documents>/central_aim_hub/openvaim`), then usual install locations.
pub fn trainer_candidates(bases: &TrainerBases) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(documents) = &bases.documents_dir {
        candidates.push(documents.join("central_aim_hub").join("openvaim"));
    }
    if let Some(local) = &bases.local_appdata {
        candidates.push(local.join("Programs").join("openVaim").join("openVaim.exe"));
        candidates.push(local.join("openVaim").join("openVaim.exe"));
    }
    if let Some(pf) = &bases.program_files {
        candidates.push(pf.join("openVaim").join("openVaim.exe"));
    }
    if let Some(pf) = &bases.program_files_x86 {
        candidates.push(pf.join("openVaim").join("openVaim.exe"));
    }
    candidates
}

/// First candidate that resolves to a runnable trainer.
pub fn detect_trainer_path(bases: &TrainerBases) -> Option<PathBuf> {
    trainer_candidates(bases)
        .into_iter()
        .find(|p| resolve_trainer_path(p).is_some())
}

/// What a configured/detected path resolves to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrainerTarget {
    /// A packaged `.exe`.
    Executable(PathBuf),
    /// An Electron dev fork: run `electron.exe` with the app folder first.
    ElectronApp { app_dir: PathBuf, electron: PathBuf },
}

/// Resolves a trainer `.exe`, or a fork folder whose
/// `app/node_modules/electron/dist/electron.exe` exists (a folder that is
/// itself the `app/` folder is accepted too). `None` when neither holds.
pub fn resolve_trainer_path(path: &Path) -> Option<TrainerTarget> {
    let is_exe = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"));
    if is_exe && path.is_file() {
        return Some(TrainerTarget::Executable(path.to_path_buf()));
    }
    let direct = path.join("node_modules/electron/dist/electron.exe");
    if direct.is_file() {
        return Some(TrainerTarget::ElectronApp {
            app_dir: path.to_path_buf(),
            electron: direct,
        });
    }
    let app_dir = path.join("app");
    let electron = app_dir.join("node_modules/electron/dist/electron.exe");
    if electron.is_file() {
        return Some(TrainerTarget::ElectronApp { app_dir, electron });
    }
    None
}

#[tauri::command]
pub fn get_trainer_path(app: AppHandle) -> Result<Option<String>, String> {
    let dir = storage::data_dir(&app)?;
    if let Some(configured) = load_trainer_path_at(&dir) {
        return Ok(Some(configured));
    }
    Ok(detect_trainer_path(&default_trainer_bases()).map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub fn set_trainer_path(app: AppHandle, path: Option<String>) -> Result<(), String> {
    let dir = storage::data_dir(&app)?;
    save_trainer_path_at(&dir, path.as_deref())
}

// ---------------------------------------------------------------------------
// Launching the trainer
// ---------------------------------------------------------------------------

/// `^[a-z0-9-]{1,64}$` (the launch-contract pattern).
pub fn is_valid_scenario_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn is_valid_mode(mode: &str) -> bool {
    matches!(mode, "train" | "test")
}

/// A fully built launch: program + argument array (never a shell string).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchPlan {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub working_dir: PathBuf,
}

/// `--drill=<scenarioKey> --mode=train|test`; the Electron fork also gets
/// the app folder as its first argument.
pub fn build_launch_plan(target: &TrainerTarget, scenario_key: &str, mode: &str) -> LaunchPlan {
    let drill_args = vec![
        format!("--drill={scenario_key}"),
        format!("--mode={mode}"),
    ];
    match target {
        TrainerTarget::Executable(exe) => LaunchPlan {
            program: exe.clone(),
            args: drill_args,
            working_dir: exe
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from(".")),
        },
        TrainerTarget::ElectronApp { app_dir, electron } => {
            let mut args = vec![app_dir.to_string_lossy().into_owned()];
            args.extend(drill_args);
            LaunchPlan {
                program: electron.clone(),
                args,
                working_dir: app_dir.clone(),
            }
        }
    }
}

/// Result of `launch_training` (mirrors the bridge type).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchTrainingResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl LaunchTrainingResult {
    pub fn success() -> Self {
        Self { ok: true, code: None, detail: None }
    }

    pub fn failed(code: &str, detail: &str) -> Self {
        Self {
            ok: false,
            code: Some(code.to_string()),
            detail: Some(detail.to_string()),
        }
    }
}

/// Pure planning step: validation, path resolution and the game guard.
/// `configured` is the stored trainer path; detection runs when it is absent.
pub fn plan_launch(
    configured: Option<&Path>,
    bases: &TrainerBases,
    scenario_key: &str,
    mode: &str,
    valorant_running: bool,
) -> Result<LaunchPlan, LaunchTrainingResult> {
    if !is_valid_scenario_key(scenario_key) {
        return Err(LaunchTrainingResult::failed("failed", "invalid_scenario_key"));
    }
    if !is_valid_mode(mode) {
        return Err(LaunchTrainingResult::failed("failed", "invalid_mode"));
    }
    let effective = configured
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .or_else(|| detect_trainer_path(bases));
    let Some(path) = effective else {
        return Err(LaunchTrainingResult::failed(
            "not_configured",
            "trainer_path_not_configured",
        ));
    };
    let Some(target) = resolve_trainer_path(&path) else {
        return Err(LaunchTrainingResult::failed(
            "not_found",
            &format!("trainer_not_found|{}", path.display()),
        ));
    };
    if valorant_running {
        return Err(LaunchTrainingResult::failed("failed", "valorant_running"));
    }
    Ok(build_launch_plan(&target, scenario_key, mode))
}

/// Parses `tasklist /NH` output (CSV or table): true when some line's image name is
/// exactly `image_name` (case-insensitive). Pure; no process inspection.
pub fn tasklist_output_contains(output: &str, image_name: &str) -> bool {
    output.lines().any(|line| {
        let first = match line.trim_start().strip_prefix('"') {
            Some(quoted) => quoted.split('"').next(),
            None => line.split_whitespace().next(),
        };
        first.is_some_and(|name| name.eq_ignore_ascii_case(image_name))
    })
}

/// Plain process-name listing only (no handles/hooks/memory access).
/// Honors `AIM_TEST_PROCESS_PREFIX` like the cue snapshot (test builds use
/// harmless dummy processes instead of the game's real image name).
pub fn is_valorant_running() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let prefix = std::env::var("AIM_TEST_PROCESS_PREFIX").unwrap_or_default();
        let image = format!("{prefix}{VALORANT_IMAGE}");
        let mut cmd = Command::new("tasklist");
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        // CSV on purpose: the table format cuts image names at 25 characters,
        // which would hide VALORANT's 27-character name and disable the guard.
        cmd.args(["/FI", &format!("IMAGENAME eq {image}"), "/NH", "/FO", "CSV"]);
        if let Ok(output) = cmd.output() {
            return tasklist_output_contains(&String::from_utf8_lossy(&output.stdout), &image);
        }
    }
    false
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchTrainingInput {
    pub scenario_key: String,
    pub mode: String,
}

#[tauri::command]
pub fn launch_training(
    app: AppHandle,
    input: LaunchTrainingInput,
) -> Result<LaunchTrainingResult, String> {
    let dir = storage::data_dir(&app)?;
    let configured = load_trainer_path_at(&dir).map(PathBuf::from);
    let plan = match plan_launch(
        configured.as_deref(),
        &default_trainer_bases(),
        &input.scenario_key,
        &input.mode,
        is_valorant_running(),
    ) {
        Ok(plan) => plan,
        Err(result) => return Ok(result),
    };

    // Argument array only: never a shell string.
    let mut cmd = Command::new(&plan.program);
    cmd.args(&plan.args)
        .current_dir(&plan.working_dir)
        // Electron forks must not inherit this (it forces node mode).
        .env_remove("ELECTRON_RUN_AS_NODE")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match cmd.spawn() {
        Ok(_child) => Ok(LaunchTrainingResult::success()),
        Err(e) => Ok(LaunchTrainingResult::failed(
            "failed",
            &format!("spawn_failed|{e}"),
        )),
    }
}

// ---------------------------------------------------------------------------
// Autostart (per-user Run key, hidden start; opt-in, off by default)
// ---------------------------------------------------------------------------

/// The `Run` value written for autostart: quoted exe + hidden-start flag.
pub fn autostart_run_value(exe: &Path) -> String {
    format!("\"{}\" {}", exe.display(), AUTOSTART_HIDDEN_ARG)
}

/// True when the process was started by the autostart entry.
pub fn starts_hidden<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|a| a.as_ref() == AUTOSTART_HIDDEN_ARG)
}

/// True when the process was started with the `--play` entry argument.
pub fn has_play_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|a| a.as_ref() == PLAY_ARG)
}

pub fn parse_autostart_enabled(value: Option<&str>) -> bool {
    value.is_some_and(|v| !v.trim().is_empty())
}

#[cfg(windows)]
fn autostart_stored_value() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey(AUTOSTART_RUN_KEY).ok()?;
    key.get_value(AUTOSTART_VALUE_NAME).ok()
}

#[cfg(windows)]
fn set_autostart_stored(on: bool) -> Result<(), String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_WRITE};
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey_with_flags(AUTOSTART_RUN_KEY, KEY_WRITE)
        .map_err(|e| crate::errors::err_d("autostart_failed", e))?;
    if on {
        let exe = std::env::current_exe()
            .map_err(|e| crate::errors::err_d("autostart_failed", e))?;
        key.set_value(AUTOSTART_VALUE_NAME, &autostart_run_value(&exe))
            .map_err(|e| crate::errors::err_d("autostart_failed", e))
    } else {
        // Clearing an absent value is fine.
        match key.delete_value(AUTOSTART_VALUE_NAME) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(crate::errors::err_d("autostart_failed", e)),
        }
    }
}

#[tauri::command]
pub fn get_autostart() -> Result<bool, String> {
    #[cfg(windows)]
    {
        Ok(parse_autostart_enabled(autostart_stored_value().as_deref()))
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn set_autostart(on: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        set_autostart_stored(on)
    }
    #[cfg(not(windows))]
    {
        let _ = on;
        Err(crate::errors::err("autostart_unsupported"))
    }
}

// ---------------------------------------------------------------------------
// Reminder: one pending reminder held by the Rust side
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingReminder {
    pub generation: u64,
    pub at_ms: i64,
    pub title: String,
    pub body: String,
}

/// Single-slot reminder state. Every schedule/cancel bumps the generation,
/// which is how the worker thread notices it was replaced or cancelled.
#[derive(Debug, Default)]
pub struct ReminderState {
    generation: u64,
    pending: Option<PendingReminder>,
}

impl ReminderState {
    /// Replaces any pending reminder; returns the new generation.
    pub fn replace(&mut self, at_ms: i64, title: String, body: String) -> u64 {
        self.generation += 1;
        let generation = self.generation;
        self.pending = Some(PendingReminder { generation, at_ms, title, body });
        generation
    }

    pub fn cancel(&mut self) {
        self.generation += 1;
        self.pending = None;
    }

    pub fn is_current(&self, generation: u64) -> bool {
        self.pending.as_ref().is_some_and(|p| p.generation == generation)
    }

    /// Clears the pending reminder only when it is still `generation`.
    pub fn take_if_current(&mut self, generation: u64) -> bool {
        if self.is_current(generation) {
            self.pending = None;
            true
        } else {
            false
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReminderDecision {
    Wait(i64),
    Fire,
    Skip,
}

/// Due now fires, unless the scheduled time is more than
/// [`REMINDER_LATE_GRACE_MS`] in the past (PC asleep), which is skipped.
pub fn reminder_decision(at_ms: i64, now_ms: i64) -> ReminderDecision {
    if now_ms < at_ms {
        ReminderDecision::Wait(at_ms - now_ms)
    } else if now_ms.saturating_sub(at_ms) > REMINDER_LATE_GRACE_MS {
        ReminderDecision::Skip
    } else {
        ReminderDecision::Fire
    }
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderInput {
    pub at_ms: i64,
    pub title: String,
    pub body: String,
}

#[tauri::command]
pub fn schedule_reminder(
    app: AppHandle,
    state: State<'_, AppState>,
    reminder: Option<ReminderInput>,
) -> Result<(), String> {
    let (generation, at_ms) = {
        let mut slot = state.reminder.lock().unwrap();
        match &reminder {
            Some(r) => {
                let gen = slot.replace(r.at_ms, r.title.clone(), r.body.clone());
                (gen, r.at_ms)
            }
            None => {
                slot.cancel();
                return Ok(());
            }
        }
    };

    let worker_app = app.clone();
    std::thread::spawn(move || {
        run_reminder_worker(worker_app, generation, at_ms);
    });
    Ok(())
}

fn run_reminder_worker(app: AppHandle, generation: u64, at_ms: i64) {
    loop {
        let (title, body) = {
            let state: State<AppState> = app.state();
            let slot = state.reminder.lock().unwrap();
            match slot.pending.as_ref().filter(|p| p.generation == generation) {
                Some(p) => (p.title.clone(), p.body.clone()),
                None => return, // replaced or cancelled
            }
        };
        match reminder_decision(at_ms, now_ms()) {
            ReminderDecision::Wait(ms) => {
                std::thread::sleep(Duration::from_millis(ms.clamp(1, REMINDER_POLL_MS) as u64));
            }
            ReminderDecision::Fire => {
                let state: State<AppState> = app.state();
                if !state.reminder.lock().unwrap().take_if_current(generation) {
                    return;
                }
                fire_reminder_notification(&app, &title, &body);
                return;
            }
            ReminderDecision::Skip => {
                let state: State<AppState> = app.state();
                let _ = state.reminder.lock().unwrap().take_if_current(generation);
                return;
            }
        }
    }
}

fn fire_reminder_notification(app: &AppHandle, title: &str, body: &str) {
    // NOTE: tauri-plugin-notification exposes no click/action callback on
    // Windows desktops, so a click cannot reliably emit `train_now`; the
    // tray "Train now" item is the reliable path (see `emit_train_now`).
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("[reminder] notification failed: {e}");
    }
}

// ---------------------------------------------------------------------------
// "Train now" (tray item; notification click where Windows allows it)
// ---------------------------------------------------------------------------

/// Opens the main window (recreating it when destroyed to the tray) and
/// emits `train_now` for `onTrainNow` listeners.
pub fn emit_train_now(app: &AppHandle) {
    crate::show_main_window(app);
    let _ = app.emit("train_now", ());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("att_game_{tag}_{nanos}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"").unwrap();
    }

    #[test]
    fn scenario_key_validation_matches_contract_pattern() {
        assert!(is_valid_scenario_key("strafe-ad-reversal"));
        assert!(is_valid_scenario_key("a"));
        assert!(is_valid_scenario_key(&"a".repeat(64)));
        assert!(is_valid_scenario_key("-"));
        assert!(is_valid_scenario_key("a--1-2"));

        assert!(!is_valid_scenario_key(""));
        assert!(!is_valid_scenario_key(&"a".repeat(65)));
        assert!(!is_valid_scenario_key("Strafe"));
        assert!(!is_valid_scenario_key("strafe_ad"));
        assert!(!is_valid_scenario_key("strafe.ad"));
        assert!(!is_valid_scenario_key("strafe/ad"));
        assert!(!is_valid_scenario_key("strafe ad"));
        assert!(!is_valid_scenario_key("café"));
    }

    #[test]
    fn mode_validation_accepts_only_train_and_test() {
        assert!(is_valid_mode("train"));
        assert!(is_valid_mode("test"));
        assert!(!is_valid_mode("Train"));
        assert!(!is_valid_mode(""));
        assert!(!is_valid_mode("practice"));
    }

    #[test]
    fn resolve_executable_and_electron_fork_shapes() {
        let dir = temp_dir("resolve");
        let exe = dir.join("openVaim.exe");
        touch(&exe);
        assert_eq!(
            resolve_trainer_path(&exe),
            Some(TrainerTarget::Executable(exe.clone()))
        );

        // Fork root: <root>/app/node_modules/electron/dist/electron.exe
        let root = dir.join("fork");
        let electron = root.join("app/node_modules/electron/dist/electron.exe");
        touch(&electron);
        assert_eq!(
            resolve_trainer_path(&root),
            Some(TrainerTarget::ElectronApp {
                app_dir: root.join("app"),
                electron: electron.clone(),
            })
        );
        // The app/ folder itself is accepted too.
        assert_eq!(
            resolve_trainer_path(&root.join("app")),
            Some(TrainerTarget::ElectronApp {
                app_dir: root.join("app"),
                electron,
            })
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_rejects_missing_and_non_exe_files() {
        let dir = temp_dir("reject");
        assert_eq!(resolve_trainer_path(&dir.join("nope.exe")), None);
        assert_eq!(resolve_trainer_path(&dir.join("missing")), None);
        let txt = dir.join("trainer.txt");
        touch(&txt);
        assert_eq!(resolve_trainer_path(&txt), None);
        // A folder with an unrelated exe but no electron dist is not a fork.
        touch(&dir.join("something.exe"));
        assert_eq!(resolve_trainer_path(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detection_prefers_sibling_fork_then_install_location() {
        let dir = temp_dir("detect");
        let documents = dir.join("Documents");
        let local = dir.join("LocalAppData");
        let sibling_electron =
            documents.join("central_aim_hub/openvaim/app/node_modules/electron/dist/electron.exe");
        touch(&sibling_electron);
        let install_exe = local.join("Programs/openVaim/openVaim.exe");
        touch(&install_exe);

        let bases = TrainerBases {
            documents_dir: Some(documents.clone()),
            local_appdata: Some(local.clone()),
            program_files: Some(dir.join("PF")),
            program_files_x86: None,
        };
        assert_eq!(
            detect_trainer_path(&bases),
            Some(documents.join("central_aim_hub").join("openvaim"))
        );

        // Without the sibling fork, the install location wins.
        fs::remove_file(&sibling_electron).unwrap();
        assert_eq!(detect_trainer_path(&bases), Some(install_exe.clone()));

        fs::remove_file(&install_exe).unwrap();
        assert_eq!(detect_trainer_path(&bases), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn launch_plan_arguments_for_exe_and_electron() {
        let exe = PathBuf::from(r"C:\Apps\openVaim\openVaim.exe");
        let plan = build_launch_plan(
            &TrainerTarget::Executable(exe.clone()),
            "strafe-ad-reversal",
            "train",
        );
        assert_eq!(plan.program, exe);
        assert_eq!(plan.args, vec!["--drill=strafe-ad-reversal", "--mode=train"]);
        assert_eq!(plan.working_dir, PathBuf::from(r"C:\Apps\openVaim"));

        let app_dir = PathBuf::from(r"C:\fork\app");
        let electron = app_dir.join("node_modules/electron/dist/electron.exe");
        let plan = build_launch_plan(
            &TrainerTarget::ElectronApp { app_dir: app_dir.clone(), electron: electron.clone() },
            "strafe-ad-reversal",
            "test",
        );
        assert_eq!(plan.program, electron);
        assert_eq!(
            plan.args,
            vec![
                app_dir.to_string_lossy().into_owned(),
                "--drill=strafe-ad-reversal".to_string(),
                "--mode=test".to_string(),
            ]
        );
        assert_eq!(plan.working_dir, app_dir);
    }

    #[test]
    fn plan_launch_codes_for_invalid_missing_and_valorant() {
        let dir = temp_dir("plan");
        let empty_bases = TrainerBases::default();

        // Validation first.
        let err = plan_launch(None, &empty_bases, "Bad Key", "train", false).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("failed"));
        assert_eq!(err.detail.as_deref(), Some("invalid_scenario_key"));
        let err = plan_launch(None, &empty_bases, "ok-key", "practice", false).unwrap_err();
        assert_eq!(err.detail.as_deref(), Some("invalid_mode"));

        // Nothing configured and nothing detected.
        let err = plan_launch(None, &empty_bases, "ok-key", "train", false).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("not_configured"));

        // Configured but missing on disk.
        let missing = dir.join("nope.exe");
        let err = plan_launch(Some(&missing), &empty_bases, "ok-key", "train", false).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("not_found"));
        assert!(err.detail.unwrap().contains("nope.exe"));

        // VALORANT running blocks an otherwise valid launch.
        let exe = dir.join("openVaim.exe");
        touch(&exe);
        let err = plan_launch(Some(&exe), &empty_bases, "ok-key", "train", true).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("failed"));
        assert_eq!(err.detail.as_deref(), Some("valorant_running"));

        let plan = plan_launch(Some(&exe), &empty_bases, "ok-key", "test", false).unwrap();
        assert_eq!(plan.program, exe);
        assert_eq!(plan.args, vec!["--drill=ok-key", "--mode=test"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replacing_game_settings_keeps_a_copy_of_the_current_ones() {
        let dir = std::env::temp_dir().join(format!("att-game-replace-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mine = serde_json::json!({ "weeklyGoal": 4 });
        save_game_settings_at(&dir, &mine).unwrap();
        replace_game_settings_at(&dir, &serde_json::json!({ "weeklyGoal": 2 })).unwrap();
        assert_eq!(load_game_settings_at(&dir)["weeklyGoal"], 2);
        let copies: Vec<_> = fs::read_dir(dir.join("backups")).unwrap().flatten().collect();
        assert_eq!(copies.len(), 1);
        let saved: Value = serde_json::from_str(&fs::read_to_string(copies[0].path()).unwrap()).unwrap();
        assert_eq!(saved, mine);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tasklist_csv_keeps_the_full_image_name() {
        let row = "\"VALORANT-Win64-Shipping.exe\",\"10140\",\"Console\",\"1\",\"5.600 K\"\r\n";
        assert!(tasklist_output_contains(row, VALORANT_IMAGE));
        assert!(!tasklist_output_contains(
            "\"NOTVALORANT-Win64-Shipping.exe\",\"9\",\"Console\",\"1\",\"1 K\"",
            VALORANT_IMAGE
        ));
    }

    #[test]
    fn tasklist_parsing_is_exact_image_match() {
        let output = "VALORANT-Win64-Shipping.exe    1234 Console    1    500,000 K\r\n";
        assert!(tasklist_output_contains(output, VALORANT_IMAGE));
        assert!(tasklist_output_contains(
            "valorant-win64-shipping.exe 9 Console 1 1 K",
            VALORANT_IMAGE
        ));
        assert!(!tasklist_output_contains("INFO: No tasks are running.", VALORANT_IMAGE));
        assert!(!tasklist_output_contains(
            "NOTVALORANT-Win64-Shipping.exe 9 Console 1 1 K",
            VALORANT_IMAGE
        ));
        assert!(!tasklist_output_contains("", VALORANT_IMAGE));
    }

    #[test]
    fn game_settings_roundtrip_and_corruption_is_tolerant() {
        let dir = temp_dir("settings");
        assert_eq!(load_game_settings_at(&dir), Value::Null);

        let value = serde_json::json!({ "weeklyGoal": 5, "pausedDays": ["2026-12-13"] });
        save_game_settings_at(&dir, &value).unwrap();
        assert_eq!(load_game_settings_at(&dir), value);
        assert!(!dir.join("game_settings.json.tmp").exists());

        fs::write(dir.join(GAME_SETTINGS_FILE), "{ corrupt").unwrap();
        assert_eq!(load_game_settings_at(&dir), Value::Null);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn trainer_path_roundtrip_clear_and_corruption() {
        let dir = temp_dir("trainer_path");
        assert_eq!(load_trainer_path_at(&dir), None);

        save_trainer_path_at(&dir, Some(r"C:\fork")).unwrap();
        assert_eq!(load_trainer_path_at(&dir).as_deref(), Some(r"C:\fork"));

        save_trainer_path_at(&dir, Some("   ")).unwrap();
        assert_eq!(load_trainer_path_at(&dir), None);

        save_trainer_path_at(&dir, Some(r"C:\x.exe")).unwrap();
        save_trainer_path_at(&dir, None).unwrap();
        assert_eq!(load_trainer_path_at(&dir), None);
        assert!(!dir.join(TRAINER_PATH_FILE).exists());

        fs::write(dir.join(TRAINER_PATH_FILE), "not json").unwrap();
        assert_eq!(load_trainer_path_at(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn autostart_value_and_hidden_detection() {
        let exe = Path::new(r"C:\Program Files\Aim Threshold Tracker\aim-threshold-tracker.exe");
        assert_eq!(
            autostart_run_value(exe),
            "\"C:\\Program Files\\Aim Threshold Tracker\\aim-threshold-tracker.exe\" --hidden"
        );
        assert!(parse_autostart_enabled(Some("\"x.exe\" --hidden")));
        assert!(!parse_autostart_enabled(Some("  ")));
        assert!(!parse_autostart_enabled(None));

        assert!(starts_hidden(["app.exe", "--hidden"]));
        assert!(!starts_hidden(["app.exe"]));
        assert!(!starts_hidden(["app.exe", "--hidden=true"]));
    }

    #[test]
    fn reminder_decision_waits_fires_and_skips_stale() {
        let at = 1_000_000_i64;
        assert_eq!(reminder_decision(at, at - 5_000), ReminderDecision::Wait(5_000));
        assert_eq!(reminder_decision(at, at), ReminderDecision::Fire);
        assert_eq!(reminder_decision(at, at + 60_000), ReminderDecision::Fire);
        // Exactly at the grace edge still fires; one ms past it is skipped.
        assert_eq!(reminder_decision(at, at + REMINDER_LATE_GRACE_MS), ReminderDecision::Fire);
        assert_eq!(reminder_decision(at, at + REMINDER_LATE_GRACE_MS + 1), ReminderDecision::Skip);
        assert_eq!(reminder_decision(at, at + 24 * 3_600_000), ReminderDecision::Skip);
    }

    #[test]
    fn reminder_state_replacement_and_cancellation_bump_generation() {
        let mut state = ReminderState::default();
        let g1 = state.replace(100, "a".into(), "b".into());
        let g2 = state.replace(200, "c".into(), "d".into());
        assert!(g2 > g1);
        assert!(!state.is_current(g1), "replaced reminder is no longer current");
        assert!(state.is_current(g2));
        assert_eq!(state.pending.as_ref().unwrap().at_ms, 200);
        assert_eq!(state.pending.as_ref().unwrap().title, "c");

        assert!(state.take_if_current(g2));
        assert!(!state.is_current(g2));
        assert!(!state.take_if_current(g2));

        let g3 = state.replace(300, "x".into(), "y".into());
        state.cancel();
        assert!(!state.is_current(g3));
    }
}
