//! Cue engine (design-v2.md, "Cue and launch").
//!
//! One thread polls a process snapshot (Toolhelp, every 2 s, no child
//! processes) and drives a PURE state machine (`step`). The thread executes
//! the returned actions: show/destroy the `cue` prompt window, persist the
//! remembered AimPro path / asked day, play chimes and emit `loop_status`.
//!
//! Launch safety: AimPro is only ever asked to close with `WM_CLOSE` — no
//! process is ever terminated.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl};
use tauri::WebviewWindowBuilder;

use crate::errors::err;
use crate::loop_state::{self, LoopSettings, COUNTED_DAY_MS};
use crate::storage;
use crate::AppState;

pub const PROMPT_TIMEOUT_MS: i64 = 45_000;
pub const RECORD_CHIME_MIN_GAP_MS: i64 = 60_000;
pub const VALORANT_CLOSE_WAIT_MS: u64 = 8_000;
/// Active time in a row on one scene before the "change scene" chime. Same
/// number as `FOCUS_ROTATE_MS` in src/lib/loop/focus.ts.
pub const SCENE_ROTATE_MS: i64 = 90_000;
/// Prompt window size, in logical pixels.
const PROMPT_SIZE: (f64, f64) = (420.0, 200.0);
const RIOT_CLOSED_SETTLE: Duration = Duration::from_secs(1);
/// How long a failed answer may keep the prompt window up to say why.
const FAILURE_NOTICE: Duration = Duration::from_secs(8);
const AIMPRO_CLOSED_GRACE_MS: i64 = 10_000;

// ---------------------------------------------------------------------------
// Pure state machine
// ---------------------------------------------------------------------------

/// Where a train prompt came from: our own "Jogar VALORANT" entry, the
/// Riot Client appearing edge (fallback), or VALORANT exiting (AFTER).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrainSource {
    Entry,
    Riot,
    After,
}

impl TrainSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrainSource::Entry => "entry",
            TrainSource::Riot => "riot",
            TrainSource::After => "after",
        }
    }
}

/// Prompt carried by `loop_status`:
/// `null | { kind: "train", source } | { kind: "play" }`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PromptInfo {
    Train { source: TrainSource },
    Play,
}

impl PromptInfo {
    pub fn kind_str(&self) -> &'static str {
        match self {
            PromptInfo::Train { .. } => "train",
            PromptInfo::Play => "play",
        }
    }
    pub fn source_str(&self) -> Option<&'static str> {
        match self {
            PromptInfo::Train { source } => Some(source.as_str()),
            PromptInfo::Play => None,
        }
    }
    pub fn is_train(&self) -> bool {
        matches!(self, PromptInfo::Train { .. })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChimeKind {
    DayCounted,
    TargetReached,
    Record,
    ChangeScene,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CueAction {
    AskTrain(TrainSource),
    AskPlay,
    ClosePrompt,
    /// VALORANT just appeared next to a running AimPro: ask AimPro to close.
    CloseAimpro,
    RememberAimproPath(String),
    Chime(ChimeKind),
    StatusChanged,
}

#[derive(Debug, Clone, Default)]
pub struct CueInputs {
    pub riot_running: bool,
    pub valorant_running: bool,
    pub aimpro_running: bool,
    /// Path of the running AimPro process (for `RememberAimproPath`).
    pub aimpro_running_path: Option<String>,
    /// Path already remembered in settings.
    pub aimpro_remembered_path: Option<String>,
    pub active_ms_today: i64,
    pub target_ms: i64,
    pub day_key: String,
    pub now_ms: i64,
    pub cue_enabled: bool,
    pub sound_enabled: bool,
    /// Game day of the last BEFORE prompt (entry/riot), persisted.
    pub asked_before: Option<String>,
    /// Game day of the last AFTER prompt, persisted.
    pub asked_after: Option<String>,
    /// Game day of the last play offer, persisted.
    pub asked_play: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CueState {
    pub prompt: Option<PromptInfo>,
    prompt_opened_ms: i64,
    day_key: String,
    riot_prev: bool,
    valorant_prev: bool,
    first_tick: bool,
    aimpro_prev: bool,
    aimpro_closed_ms: Option<i64>,
    play_asked_day: Option<String>,
    /// Last game day VALORANT was seen running: BEFORE is over for that day.
    played_day: Option<String>,
    prev_active_ms: i64,
    prev_flags: Option<(bool, bool, bool)>,
    train_click_pending: bool,
    prev_scene_streak: Option<i64>,
}

impl Default for CueState {
    fn default() -> Self {
        Self {
            prompt: None,
            prompt_opened_ms: 0,
            day_key: String::new(),
            riot_prev: false,
            valorant_prev: false,
            first_tick: true,
            aimpro_prev: false,
            aimpro_closed_ms: None,
            play_asked_day: None,
            played_day: None,
            prev_active_ms: 0,
            prev_flags: None,
            train_click_pending: false,
            prev_scene_streak: None,
        }
    }
}

impl CueState {
    /// Opens a prompt directly (the BEFORE/entry path via `play_valorant`),
    /// bypassing the edge detection in `step`.
    pub fn open_prompt(&mut self, prompt: PromptInfo, now_ms: i64) {
        self.prompt = Some(prompt);
        self.prompt_opened_ms = now_ms;
    }

    /// Called when the user clicks "Treinar" on the prompt: the next `step`
    /// resets the AimPro-engagement tracking ("since the last Train click").
    pub fn mark_train_clicked(&mut self) {
        self.train_click_pending = true;
        self.prompt = None;
    }

    /// True once per streak, when the rounds in a row on one scene pass 90 s.
    /// What was already stored at startup is the baseline and never chimes.
    pub fn scene_change_due(&mut self, streak_ms: i64, aimpro_running: bool) -> bool {
        let prev = self.prev_scene_streak.replace(streak_ms);
        aimpro_running && prev.is_some_and(|p| p < SCENE_ROTATE_MS) && streak_ms >= SCENE_ROTATE_MS
    }

    pub fn step(&mut self, inputs: &CueInputs) -> Vec<CueAction> {
        let mut actions: Vec<CueAction> = Vec::new();
        let prompt_before = self.prompt;
        let flags_before = self.prev_flags;
        let flags_now = (
            inputs.riot_running,
            inputs.valorant_running,
            inputs.aimpro_running,
        );

        // Game-day rollover: fresh engagement / crossing tracking. On the first
        // tick, what is already stored is the baseline and never chimes.
        if self.day_key != inputs.day_key {
            self.day_key = inputs.day_key.clone();
            self.play_asked_day = if self.first_tick {
                inputs.asked_play.clone().filter(|day| *day == inputs.day_key)
            } else {
                None
            };
            self.prev_active_ms = if self.first_tick { inputs.active_ms_today } else { 0 };
            if !self.first_tick && self.prompt.take().is_some() {
                actions.push(CueAction::ClosePrompt);
            }
        }
        if self.train_click_pending {
            self.train_click_pending = false;
            self.play_asked_day = None;
        }

        // While the game runs: never any window or sound.
        if inputs.valorant_running {
            // AimPro's own readme: never leave it open while VALORANT runs. The
            // client can start the game long after any check made at launch.
            if !self.valorant_prev && inputs.aimpro_running && inputs.cue_enabled {
                actions.push(CueAction::CloseAimpro);
            }
            self.played_day = Some(inputs.day_key.clone());
            if self.prompt.is_some() {
                self.prompt = None;
                actions.push(CueAction::ClosePrompt);
            }
            self.riot_prev = inputs.riot_running;
            self.aimpro_prev = inputs.aimpro_running;
            self.aimpro_closed_ms = None;
            self.valorant_prev = true;
            self.first_tick = false;
            self.prev_active_ms = inputs.active_ms_today;
            self.prev_flags = Some(flags_now);
            if flags_before != Some(flags_now) || prompt_before != self.prompt {
                actions.push(CueAction::StatusChanged);
            }
            return actions;
        }

        if inputs.aimpro_running {
            if let (Some(path), remembered) = (
                inputs.aimpro_running_path.as_deref(),
                inputs.aimpro_remembered_path.as_deref(),
            ) {
                if remembered != Some(path) {
                    actions.push(CueAction::RememberAimproPath(path.to_string()));
                }
            }
        }

        // Prompt closes itself after 45 s.
        let mut expired = false;
        if self.prompt.is_some() && inputs.now_ms - self.prompt_opened_ms >= PROMPT_TIMEOUT_MS {
            self.prompt = None;
            expired = true;
            actions.push(CueAction::ClosePrompt);
        }

        // Crossing edges for chimes / AskPlay.
        let prev = self.prev_active_ms;
        let now_active = inputs.active_ms_today;
        if prev < COUNTED_DAY_MS && now_active >= COUNTED_DAY_MS {
            actions.push(CueAction::Chime(ChimeKind::DayCounted));
        }
        let target = inputs.target_ms.max(1);
        if prev < target && now_active >= target {
            actions.push(CueAction::Chime(ChimeKind::TargetReached));
        }

        // AskPlay when AimPro closes, never over a running round. The last round
        // may still be importing, so the offer stays open for a few seconds.
        if inputs.aimpro_running {
            self.aimpro_closed_ms = None;
        } else if self.aimpro_prev {
            self.aimpro_closed_ms = Some(inputs.now_ms);
        }
        let just_closed = self
            .aimpro_closed_ms
            .is_some_and(|at| inputs.now_ms - at <= AIMPRO_CLOSED_GRACE_MS);
        if just_closed
            && inputs.cue_enabled
            && now_active >= COUNTED_DAY_MS
            && inputs.asked_after.as_deref() != Some(inputs.day_key.as_str())
            && self.prompt.is_none()
            && self.play_asked_day.as_deref() != Some(inputs.day_key.as_str())
        {
            self.play_asked_day = Some(inputs.day_key.clone());
            self.prompt = Some(PromptInfo::Play);
            self.prompt_opened_ms = inputs.now_ms;
            actions.push(CueAction::AskPlay);
        }
        self.aimpro_prev = inputs.aimpro_running;

        // AskTrain BEFORE (fallback): Riot Client appearing edge (or already
        // open at startup), today not counted and not asked-before, cue on,
        // game and AimPro closed. At most one BEFORE prompt per game day.
        let riot_edge = inputs.riot_running && (!self.riot_prev || self.first_tick);
        let before_today =
            inputs.asked_before.as_deref() == Some(inputs.day_key.as_str());
        let mut asked: Option<TrainSource> = None;
        if !expired
            && riot_edge
            && inputs.cue_enabled
            && !inputs.aimpro_running
            && self.prompt.is_none()
            && now_active < COUNTED_DAY_MS
            && !before_today
            // The client shows its window again after a match: that is AFTER.
            && self.played_day.as_deref() != Some(inputs.day_key.as_str())
        {
            asked = Some(TrainSource::Riot);
        }
        // AskTrain AFTER: VALORANT just exited and today is still not
        // counted and not asked-after. At most one AFTER prompt per day.
        let valorant_exited = !inputs.valorant_running && self.valorant_prev;
        let after_today =
            inputs.asked_after.as_deref() == Some(inputs.day_key.as_str());
        if asked.is_none()
            && !expired
            && valorant_exited
            && inputs.cue_enabled
            && !inputs.aimpro_running
            && self.prompt.is_none()
            && now_active < COUNTED_DAY_MS
            && !after_today
        {
            asked = Some(TrainSource::After);
        }
        if let Some(source) = asked {
            self.prompt = Some(PromptInfo::Train { source });
            self.prompt_opened_ms = inputs.now_ms;
            self.play_asked_day = None;
            actions.push(CueAction::AskTrain(source));
        }

        self.riot_prev = inputs.riot_running;
        self.valorant_prev = inputs.valorant_running;
        self.first_tick = false;
        self.prev_active_ms = now_active;
        self.prev_flags = Some(flags_now);
        if flags_before != Some(flags_now) || prompt_before != self.prompt {
            actions.push(CueAction::StatusChanged);
        }
        actions
    }
}

// ---------------------------------------------------------------------------
// Process snapshot (Toolhelp; no child processes)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcSnapshot {
    /// The Riot Client WINDOW is open. Its process proves nothing: closing the
    /// window leaves it in the tray for hours, between games and after them.
    pub riot_running: bool,
    pub valorant_running: bool,
    pub aimpro_running: bool,
    pub aimpro_path: Option<String>,
    pub aimpro_pids: Vec<u32>,
    pub riot_pids: Vec<u32>,
}

pub const RIOT_IMAGES: [&str; 2] = ["riotclientservices.exe", "riot client.exe"];
/// The game itself and the small starter that runs a few seconds before it.
pub const VALORANT_IMAGES: [&str; 2] = ["valorant-win64-shipping.exe", "valorant.exe"];
pub const AIMPRO_IMAGES: [&str; 2] = ["aimpro.exe", "aimtrain-win64-shipping.exe"];

/// Optional env prefix prepended to every watched image name (test builds:
/// harmless dummy processes, e.g. `t-` -> `t-VALORANT-Win64-Shipping.exe`).
pub fn process_image_prefix() -> String {
    std::env::var("AIM_TEST_PROCESS_PREFIX").unwrap_or_default()
}

fn watched_name(base: &str, prefix: &str) -> String {
    format!("{prefix}{base}").to_ascii_lowercase()
}

#[cfg(windows)]
pub fn snapshot_processes() -> ProcSnapshot {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut snap = ProcSnapshot::default();
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        let invalid = -1isize as *mut core::ffi::c_void;
        if handle.is_null() || handle == invalid {
            return snap;
        }
        let prefix = process_image_prefix();
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(handle, &mut entry);
        while ok != 0 {
            let name_raw: Vec<u16> = entry
                .szExeFile
                .iter()
                .take_while(|&&c| c != 0)
                .copied()
                .collect();
            let name = String::from_utf16_lossy(&name_raw).to_ascii_lowercase();
            let pid = entry.th32ProcessID;
            let is_riot = RIOT_IMAGES.iter().any(|b| name == watched_name(b, &prefix));
            let is_valorant = VALORANT_IMAGES.iter().any(|b| name == watched_name(b, &prefix));
            let is_aimpro = AIMPRO_IMAGES.iter().any(|b| name == watched_name(b, &prefix));
            if is_riot {
                snap.riot_pids.push(pid);
            } else if is_valorant {
                snap.valorant_running = true;
            } else if is_aimpro {
                snap.aimpro_running = true;
                snap.aimpro_pids.push(pid);
                // Only the launcher can be started again; the native engine cannot.
                if snap.aimpro_path.is_none() && name == watched_name(AIMPRO_IMAGES[0], &prefix) {
                    snap.aimpro_path = process_path(pid);
                }
            }
            ok = Process32NextW(handle, &mut entry);
        }
        let _ = CloseHandle(handle);
    }
    snap.riot_running = !snap.riot_pids.is_empty() && has_open_window(&snap.riot_pids);
    snap
}

#[cfg(not(windows))]
pub fn snapshot_processes() -> ProcSnapshot {
    ProcSnapshot::default()
}

#[cfg(windows)]
fn process_path(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        let _ = CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        buf.truncate(len as usize);
        Some(String::from_utf16_lossy(&buf))
    }
}

/// Visible top-level windows of the given pids.
#[cfg(windows)]
fn visible_windows(pids: &[u32]) -> Vec<windows_sys::Win32::Foundation::HWND> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, IsWindowVisible,
    };
    struct Ctx<'a> {
        pids: &'a [u32],
        windows: Vec<HWND>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> i32 {
        let ctx = &mut *(lparam as *mut Ctx<'static>);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if ctx.pids.contains(&pid) && IsWindowVisible(hwnd) != 0 {
            ctx.windows.push(hwnd);
        }
        1
    }
    let mut ctx = Ctx { pids, windows: Vec::new() };
    unsafe {
        let _ = EnumWindows(Some(cb), &mut ctx as *mut Ctx<'_> as LPARAM);
    }
    ctx.windows
}

/// Is one of those windows really on screen (not minimized, not a helper)?
#[cfg(windows)]
fn has_open_window(pids: &[u32]) -> bool {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic};
    visible_windows(pids).into_iter().any(|hwnd| unsafe {
        let mut r: RECT = std::mem::zeroed();
        IsIconic(hwnd) == 0
            && GetWindowRect(hwnd, &mut r) != 0
            && r.right - r.left > 100
            && r.bottom - r.top > 30
    })
}

/// Asks every visible top-level window of the given pids to close (`WM_CLOSE`).
/// NEVER terminates a process.
#[cfg(windows)]
pub fn request_close_pids(pids: &[u32]) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
    for hwnd in visible_windows(pids) {
        unsafe {
            let _ = PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }
}

#[cfg(not(windows))]
pub fn request_close_pids(_pids: &[u32]) {}

// ---------------------------------------------------------------------------
// Paths / availability
// ---------------------------------------------------------------------------

pub fn desktop_aimpro_link() -> Option<PathBuf> {
    let profile = std::env::var_os("USERPROFILE").map(PathBuf::from)?;
    Some(profile.join("Desktop").join("AimPro.lnk"))
}

pub fn aimpro_available(snapshot: &ProcSnapshot, settings: &LoopSettings) -> bool {
    if snapshot.aimpro_path.is_some() {
        return true;
    }
    if let Some(p) = &settings.aimpro_path {
        if Path::new(p).is_file() {
            return true;
        }
    }
    desktop_aimpro_link().is_some_and(|p| p.is_file())
}

/// `%ProgramData%\Riot Games\RiotClientInstalls.json` -> `rc_default`.
pub fn riot_client_default() -> Option<PathBuf> {
    let program_data = std::env::var_os("ProgramData")
        .map(PathBuf::from)
        .or_else(|| dirs::data_dir().map(|d| d.join("Programs")))?;
    let file = program_data
        .join("Riot Games")
        .join("RiotClientInstalls.json");
    let text = std::fs::read_to_string(file).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let raw = v.get("rc_default")?.as_str()?.trim();
    if raw.is_empty() {
        None
    } else {
        Some(PathBuf::from(raw))
    }
}

pub fn valorant_available() -> bool {
    riot_client_default().is_some_and(|p| p.is_file())
}

// ---------------------------------------------------------------------------
// Status + commands
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopStatus {
    pub aimpro_available: bool,
    pub aimpro_running: bool,
    pub riot_running: bool,
    pub valorant_running: bool,
    pub valorant_available: bool,
    pub active_ms_today: i64,
    pub day_key: String,
    pub prompt: Option<PromptInfo>,
}

pub fn build_status(
    app: &AppHandle,
    snapshot: &ProcSnapshot,
    settings: &LoopSettings,
    prompt: Option<PromptInfo>,
) -> LoopStatus {
    let (day_key, active_ms_today) = loop_state::active_today(&app.state::<AppState>());
    LoopStatus {
        aimpro_available: aimpro_available(snapshot, settings),
        aimpro_running: snapshot.aimpro_running,
        riot_running: snapshot.riot_running,
        valorant_running: snapshot.valorant_running,
        valorant_available: valorant_available(),
        active_ms_today,
        day_key,
        prompt,
    }
}

/// Recomputes the status and emits `loop_status` when it changed.
pub fn refresh_status(app: &AppHandle) -> LoopStatus {
    refresh_status_with(app, snapshot_processes())
}

fn refresh_status_with(app: &AppHandle, snapshot: ProcSnapshot) -> LoopStatus {
    let (settings, prompt) = {
        let state: State<AppState> = app.state();
        let s = state.loop_settings.lock().unwrap().clone();
        let p = state.cue_state.lock().unwrap().prompt;
        (s, p)
    };
    let status = build_status(app, &snapshot, &settings, prompt);
    let changed = {
        let state: State<AppState> = app.state();
        let mut last = state.last_loop_status.lock().unwrap();
        let changed = last.as_ref() != Some(&status);
        if changed {
            *last = Some(status.clone());
        }
        changed
    };
    if changed {
        let _ = app.emit("loop_status", &status);
    }
    status
}

#[tauri::command]
pub fn get_loop_status(app: AppHandle) -> Result<LoopStatus, String> {
    Ok(refresh_status(&app))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl LaunchResult {
    fn ok() -> Self {
        Self { ok: true, code: None }
    }
    fn failed(code: &str) -> Self {
        Self { ok: false, code: Some(code.to_string()) }
    }
    fn prompt_shown() -> Self {
        Self { ok: true, code: Some("prompt_shown".to_string()) }
    }
}

/// Remembered path, else the running process path, else the Desktop
/// shortcut. Codes: `not_found`, `valorant_running`, `failed`.
pub fn start_aimpro_inner(app: &AppHandle) -> LaunchResult {
    let state: State<AppState> = app.state();
    let _launch = state.launch_lock.lock().unwrap();
    start_aimpro_locked(app)
}

/// Caller holds `launch_lock`: one launch at a time, so AimPro and VALORANT
/// never start from two clicks that did not see each other.
fn start_aimpro_locked(app: &AppHandle) -> LaunchResult {
    let snapshot = snapshot_processes();
    if snapshot.valorant_running {
        return LaunchResult::failed("valorant_running");
    }
    if snapshot.aimpro_running {
        return LaunchResult::ok();
    }
    let settings = {
        let state: State<AppState> = app.state();
        let s = state.loop_settings.lock().unwrap().clone();
        s
    };
    // A remembered path that is gone (AimPro moved or updated) falls back to the shortcut.
    if let Some(path) = settings.aimpro_path.as_deref().map(Path::new).filter(|p| p.is_file()) {
        return launch_aimpro_path(path);
    }
    match desktop_aimpro_link() {
        Some(link) if link.is_file() => launch_aimpro_link(&link),
        _ => LaunchResult::failed("not_found"),
    }
}

#[cfg(windows)]
fn launch_aimpro_path(path: &Path) -> LaunchResult {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
    {
        return launch_aimpro_link(path);
    }
    let mut command = std::process::Command::new(path);
    if let Some(dir) = path.parent() {
        command.current_dir(dir);
    }
    match command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(_) => LaunchResult::ok(),
        Err(_) => LaunchResult::failed("failed"),
    }
}

#[cfg(not(windows))]
fn launch_aimpro_path(path: &Path) -> LaunchResult {
    match std::process::Command::new(path).spawn() {
        Ok(_) => LaunchResult::ok(),
        Err(_) => LaunchResult::failed("failed"),
    }
}

#[cfg(windows)]
fn launch_aimpro_link(link: &Path) -> LaunchResult {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }
    unsafe {
        let op = wide("open");
        let file = wide(&link.to_string_lossy());
        let ret = ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1, // SW_SHOWNORMAL
        );
        if (ret as isize) > 32 {
            LaunchResult::ok()
        } else {
            LaunchResult::failed("failed")
        }
    }
}

#[cfg(not(windows))]
fn launch_aimpro_link(_link: &Path) -> LaunchResult {
    LaunchResult::failed("failed")
}

#[tauri::command]
pub async fn start_aimpro(app: AppHandle) -> Result<LaunchResult, String> {
    // May wait for another launch to finish, so not on the window thread.
    tauri::async_runtime::spawn_blocking(move || start_aimpro_inner(&app))
        .await
        .map_err(|e| crate::errors::err_d("train_failed", e))
}

/// Asks AimPro to close (`WM_CLOSE`, never kills), waits up to 8 s, then
/// launches VALORANT via `rc_default`. Codes: `not_found`,
/// `aimpro_still_open`, `failed`.
pub fn open_valorant_inner(app: &AppHandle) -> LaunchResult {
    let state: State<AppState> = app.state();
    let _launch = state.launch_lock.lock().unwrap();
    let snapshot = snapshot_processes();
    if snapshot.aimpro_running {
        request_close_pids(&snapshot.aimpro_pids);
        let deadline = std::time::Instant::now() + Duration::from_millis(VALORANT_CLOSE_WAIT_MS);
        loop {
            if !snapshot_processes().aimpro_running {
                break;
            }
            if std::time::Instant::now() >= deadline {
                return LaunchResult::failed("aimpro_still_open");
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    let Some(rc) = riot_client_default().filter(|p| p.is_file()) else {
        return LaunchResult::failed("not_found");
    };
    match std::process::Command::new(&rc)
        .args(["--launch-product=valorant", "--launch-patchline=live"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(_) => LaunchResult::ok(),
        Err(_) => LaunchResult::failed("failed"),
    }
}

#[tauri::command]
pub async fn open_valorant(app: AppHandle) -> Result<LaunchResult, String> {
    // Waits for AimPro to close, so it must not run on the window thread.
    tauri::async_runtime::spawn_blocking(move || open_valorant_inner(&app))
        .await
        .map_err(|e| crate::errors::err_d("play_failed", e))
}

/// The "Jogar VALORANT" entry point (button, tray item, `--play` shortcut):
/// today counted or cue disabled -> open the game; otherwise show the
/// BEFORE prompt with source "entry" (at most one BEFORE prompt per day —
/// a later click the same day goes direct).
pub fn play_valorant_inner(app: &AppHandle) -> LaunchResult {
    let snapshot = snapshot_processes();
    if snapshot.valorant_running {
        return LaunchResult::failed("valorant_running");
    }
    let (settings, day_key, active_ms) = {
        let state: State<AppState> = app.state();
        let settings = state.loop_settings.lock().unwrap().clone();
        let (day_key, active_ms) = loop_state::active_today(&state);
        (settings, day_key, active_ms)
    };
    if active_ms >= COUNTED_DAY_MS || !settings.cue_enabled {
        return open_valorant_inner(app);
    }
    #[derive(PartialEq)]
    enum Decision {
        AlreadyOpen,
        Direct,
        Show,
    }
    let decision = {
        let state: State<AppState> = app.state();
        let mut cue = state.cue_state.lock().unwrap();
        if cue.prompt.is_some() {
            Decision::AlreadyOpen
        } else if settings.asked_before.as_deref() == Some(day_key.as_str()) {
            Decision::Direct
        } else {
            cue.open_prompt(
                PromptInfo::Train { source: TrainSource::Entry },
                chrono::Utc::now().timestamp_millis(),
            );
            Decision::Show
        }
    };
    match decision {
        Decision::AlreadyOpen => LaunchResult::prompt_shown(),
        Decision::Direct => open_valorant_inner(app),
        Decision::Show => {
            if !show_prompt_window(app, PromptInfo::Train { source: TrainSource::Entry }, &day_key) {
                return open_valorant_inner(app);
            }
            persist_settings(app, |s| s.asked_before = Some(day_key.clone()));
            refresh_status(app);
            LaunchResult::prompt_shown()
        }
    }
}

#[tauri::command]
pub async fn play_valorant(app: AppHandle) -> Result<LaunchResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || play_valorant_inner(&app))
        .await
        .map_err(|e| crate::errors::err_d("play_failed", e))?;
    Ok(result)
}

/// Train from a BEFORE/riot prompt: `WM_CLOSE` the Riot Client windows and
/// start AimPro only once they stayed closed for a moment with no game process
/// (wait up to 8 s). The client may stay in the tray; only VALORANT itself must
/// never run next to AimPro. If the game appears, start nothing
/// (`game_already_open`). NEVER terminates a process.
fn train_riot_sequence(app: &AppHandle) -> LaunchResult {
    let state: State<AppState> = app.state();
    let _launch = state.launch_lock.lock().unwrap();
    let first = snapshot_processes();
    if first.riot_running && !first.valorant_running {
        request_close_pids(&first.riot_pids);
    }
    let deadline = std::time::Instant::now() + Duration::from_millis(VALORANT_CLOSE_WAIT_MS);
    let mut closed_since: Option<std::time::Instant> = None;
    loop {
        let snap = snapshot_processes();
        let now = std::time::Instant::now();
        if snap.valorant_running {
            finalize_prompt_log(app, "blocked");
            return LaunchResult::failed("game_already_open");
        }
        if snap.riot_running {
            closed_since = None;
        } else if now - *closed_since.get_or_insert(now) >= RIOT_CLOSED_SETTLE {
            break;
        }
        if now >= deadline {
            finalize_prompt_log(app, "blocked");
            return LaunchResult::failed("riot_still_open");
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let result = start_aimpro_locked(app);
    if result.code.as_deref() == Some("valorant_running") {
        finalize_prompt_log(app, "blocked");
        return LaunchResult::failed("game_already_open");
    }
    finalize_prompt_log(app, "train");
    result
}

#[tauri::command]
pub async fn answer_cue(app: AppHandle, action: String) -> Result<LaunchResult, String> {
    if !matches!(action.as_str(), "train" | "play" | "later") {
        return Err(err("invalid_action"));
    }
    let prompt = {
        let state: State<AppState> = app.state();
        let mut cue = state.cue_state.lock().unwrap();
        let prompt = cue.prompt.take();
        if action == "train" && prompt.is_some() {
            cue.train_click_pending = true;
        }
        prompt
    };
    // The prompt ended (45 s or the game) while this click was on its way, and
    // whatever comes after it already started.
    let Some(prompt) = prompt else {
        close_prompt_window(&app);
        return Ok(LaunchResult::ok());
    };
    let result = match action.as_str() {
        "later" => {
            finalize_prompt_log(&app, "later");
            LaunchResult::ok()
        }
        "play" => {
            finalize_prompt_log(&app, "play");
            let app2 = app.clone();
            tauri::async_runtime::spawn_blocking(move || open_valorant_inner(&app2))
                .await
                .map_err(|e| crate::errors::err_d("play_failed", e))?
        }
        _ => {
            let is_riot = prompt == PromptInfo::Train { source: TrainSource::Riot };
            if is_riot {
                let app2 = app.clone();
                tauri::async_runtime::spawn_blocking(move || train_riot_sequence(&app2))
                    .await
                    .map_err(|e| crate::errors::err_d("train_failed", e))?
            } else {
                finalize_prompt_log(&app, "train");
                let app2 = app.clone();
                tauri::async_runtime::spawn_blocking(move || start_aimpro_inner(&app2))
                    .await
                    .map_err(|e| crate::errors::err_d("train_failed", e))?
            }
        }
    };
    // A failure stays on screen so the page can say why, except next to the game.
    let game = matches!(result.code.as_deref(), Some("game_already_open" | "valorant_running"));
    if result.ok || game {
        close_prompt_window(&app);
    } else {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(FAILURE_NOTICE);
            let idle = app.state::<AppState>().cue_state.lock().unwrap().prompt.is_none();
            if idle {
                close_prompt_window(&app);
            }
        });
    }
    refresh_status(&app);
    Ok(result)
}

#[tauri::command]
pub fn set_keep_alive(app: AppHandle, on: bool) -> Result<(), String> {
    let state: State<AppState> = app.state();
    state.keep_alive.store(on, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

// ---------------------------------------------------------------------------
// Cue log: every prompt and its answer, appended to `cue_log.json`
// ---------------------------------------------------------------------------

pub const CUE_LOG_FILE: &str = "cue_log.json";
pub const CUE_LOG_CAP: usize = 1000;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CueLogEntry {
    pub at_ms: i64,
    pub day_key: String,
    pub kind: String,
    #[serde(default)]
    pub source: Option<String>,
    pub answer: String,
}

#[derive(Debug, Clone)]
pub struct CueLogPending {
    pub day_key: String,
    pub kind: String,
    pub source: Option<String>,
}

/// Tolerant read: missing/corrupt yields an empty log (never panics).
pub fn load_cue_log_at(dir: &Path) -> Vec<CueLogEntry> {
    std::fs::read_to_string(dir.join(CUE_LOG_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Append one entry, keep at most the newest [`CUE_LOG_CAP`], atomic write.
pub fn append_cue_log_at(dir: &Path, entry: CueLogEntry) -> Result<(), String> {
    let mut log = load_cue_log_at(dir);
    log.push(entry);
    if log.len() > CUE_LOG_CAP {
        let excess = log.len() - CUE_LOG_CAP;
        log.drain(..excess);
    }
    let bytes = serde_json::to_vec_pretty(&log)
        .map_err(|e| crate::errors::err_d("json_serialize_failed", e))?;
    storage::atomic_write(&dir.join(CUE_LOG_FILE), &bytes)
}

#[tauri::command]
pub fn get_cue_log(app: AppHandle) -> Result<Vec<CueLogEntry>, String> {
    let dir = storage::data_dir(&app)?;
    Ok(load_cue_log_at(&dir))
}

fn set_pending_prompt_log(app: &AppHandle, prompt: PromptInfo, day_key: &str) {
    let state: State<AppState> = app.state();
    let mut pending = state.prompt_log_pending.lock().unwrap();
    if pending.is_none() {
        *pending = Some(CueLogPending {
            day_key: day_key.to_string(),
            kind: prompt.kind_str().to_string(),
            source: prompt.source_str().map(str::to_string),
        });
    }
}

/// Finalizes the pending prompt's log entry (no-op when nothing is pending).
pub fn finalize_prompt_log(app: &AppHandle, answer: &str) {
    let pending = {
        let state: State<AppState> = app.state();
        let p = state.prompt_log_pending.lock().unwrap().take();
        p
    };
    let Some(pending) = pending else { return };
    if let Ok(dir) = storage::data_dir(app) {
        let _ = append_cue_log_at(
            &dir,
            CueLogEntry {
                at_ms: chrono::Utc::now().timestamp_millis(),
                day_key: pending.day_key,
                kind: pending.kind,
                source: pending.source,
                answer: answer.to_string(),
            },
        );
    }
}

// ---------------------------------------------------------------------------
// Prompt window ("cue")
// ---------------------------------------------------------------------------

/// Optional test override `AIM_TEST_WINDOW_POS="x,y"`: both windows are
/// placed there, unfocused (the user may have a video playing).
pub fn test_window_pos() -> Option<(f64, f64)> {
    let raw = std::env::var("AIM_TEST_WINDOW_POS").ok()?;
    let mut parts = raw.split(',');
    let x: f64 = parts.next()?.trim().parse().ok()?;
    let y: f64 = parts.next()?.trim().parse().ok()?;
    Some((x, y))
}

/// False when the window could not be created: the prompt is dropped, so it
/// never blocks the game.
pub fn show_prompt_window(app: &AppHandle, prompt: PromptInfo, day_key: &str) -> bool {
    set_pending_prompt_log(app, prompt, day_key);
    if let Some(window) = app.get_webview_window("cue") {
        show_without_focus(&window);
        return true;
    }
    let built = WebviewWindowBuilder::new(app, "cue", WebviewUrl::App("index.html#cue".into()))
        .title("Central Aim")
        .inner_size(PROMPT_SIZE.0, PROMPT_SIZE.1)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .transparent(false)
        .resizable(false)
        .visible(false)
        .build();
    match built {
        Ok(window) => {
            place_prompt(app, &window);
            show_without_focus(&window);
            true
        }
        Err(e) => {
            eprintln!("[cue] prompt window failed: {e}");
            let state: State<AppState> = app.state();
            state.cue_state.lock().unwrap().prompt = None;
            *state.prompt_log_pending.lock().unwrap() = None;
            false
        }
    }
}

/// `WebviewWindow::show` activates the window; a prompt must never take the
/// keyboard from a game or a video.
pub fn show_without_focus(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
        if let Ok(hwnd) = window.hwnd() {
            unsafe { ShowWindow(hwnd.0 as _, SW_SHOWNOACTIVATE) };
            return;
        }
    }
    let _ = window.show();
}

/// Bottom-right corner of the primary monitor's work area. The window first
/// moves to its monitor and is sized there, because each monitor has its own
/// scale and a size set on another one cuts the text.
fn place_prompt(app: &AppHandle, window: &tauri::WebviewWindow) {
    use tauri::{LogicalSize, PhysicalPosition};
    let size = LogicalSize::new(PROMPT_SIZE.0, PROMPT_SIZE.1);
    if let Some((x, y)) = test_window_pos() {
        let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
        let _ = window.set_size(size);
        return;
    }
    let Ok(Some(monitor)) = app.primary_monitor() else { return };
    let area = monitor.work_area();
    let _ = window.set_position(PhysicalPosition::new(area.position.x, area.position.y));
    let _ = window.set_size(size);
    let Ok(outer) = window.outer_size() else { return };
    let margin = (12.0 * monitor.scale_factor()).round() as i32;
    let _ = window.set_position(PhysicalPosition::new(
        area.position.x + area.size.width as i32 - outer.width as i32 - margin,
        area.position.y + area.size.height as i32 - outer.height as i32 - margin,
    ));
}

pub fn close_prompt_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("cue") {
        let _ = w.destroy();
    }
}

// ---------------------------------------------------------------------------
// Chimes: short sine tones synthesized to an in-memory WAV (-18 dBFS peak)
// ---------------------------------------------------------------------------

const CHIME_SAMPLE_RATE: u32 = 22_050;

fn wav_bytes(notes: &[(f64, f64)]) -> Vec<u8> {
    // notes: (freq Hz, dur_active s). 5 ms gaps between notes.
    let gap_s = 0.005_f64;
    let total_s: f64 = notes.iter().map(|n| n.1).sum::<f64>() + gap_s * (notes.len() - 1) as f64;
    let n_samples = (total_s * CHIME_SAMPLE_RATE as f64) as usize;
    let peak = 10f64.powf(-18.0 / 20.0); // ≈ 0.126 (-18 dBFS)
    let mut samples: Vec<i16> = Vec::with_capacity(n_samples);
    for (i, (freq, dur)) in notes.iter().enumerate() {
        let n = (dur * CHIME_SAMPLE_RATE as f64) as usize;
        for j in 0..n {
            let t = j as f64 / CHIME_SAMPLE_RATE as f64;
            let fade = (j as f64 / (0.01 * CHIME_SAMPLE_RATE as f64)).min(1.0)
                * ((n - j) as f64 / (0.02 * CHIME_SAMPLE_RATE as f64)).min(1.0);
            let v = peak * fade * (2.0 * std::f64::consts::PI * freq * t).sin();
            samples.push((v * i16::MAX as f64).round() as i16);
        }
        if i + 1 < notes.len() {
            let g = (gap_s * CHIME_SAMPLE_RATE as f64) as usize;
            samples.extend(std::iter::repeat_n(0, g));
        }
    }
    let data_len = (samples.len() * 2) as u32;
    let mut out: Vec<u8> = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&CHIME_SAMPLE_RATE.to_le_bytes());
    out.extend_from_slice(&(CHIME_SAMPLE_RATE * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in &samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

#[cfg(windows)]
pub fn play_chime(kind: ChimeKind) {
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    // Static buffers: PlaySoundW(async) reads them after this returns.
    static WAVS: [std::sync::OnceLock<Vec<u8>>; 4] = [const { std::sync::OnceLock::new() }; 4];
    let (slot, notes): (usize, &[(f64, f64)]) = match kind {
        ChimeKind::DayCounted => (0, &[(660.0, 0.18)]),
        ChimeKind::TargetReached => (1, &[(880.0, 0.12), (1174.66, 0.22)]),
        ChimeKind::Record => (2, &[(987.77, 0.09), (1318.51, 0.09), (1567.98, 0.18)]),
        // Falling pair: the only one that goes down, so it is told apart by ear.
        ChimeKind::ChangeScene => (3, &[(783.99, 0.12), (587.33, 0.2)]),
    };
    let bytes = WAVS[slot].get_or_init(|| wav_bytes(notes));
    unsafe {
        let _ = PlaySoundW(
            bytes.as_ptr() as windows_sys::core::PCWSTR,
            std::ptr::null_mut(),
            SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
        );
    }
}

#[cfg(not(windows))]
pub fn play_chime(_kind: ChimeKind) {}

fn maybe_play_chime(app: &AppHandle, kind: ChimeKind, snapshot: &ProcSnapshot) {
    if snapshot.valorant_running {
        return;
    }
    let sound = {
        let state: State<AppState> = app.state();
        let s = state.loop_settings.lock().unwrap().sound_enabled;
        s
    };
    if sound {
        play_chime(kind);
    }
}

// ---------------------------------------------------------------------------
// Cue thread
// ---------------------------------------------------------------------------

/// `play_on_start`: launched through the `--play` entry.
pub fn spawn_cue_thread(app: AppHandle, play_on_start: bool) {
    std::thread::Builder::new()
        .name("cue-engine".into())
        .spawn(move || cue_loop(app, play_on_start))
        .ok();
}

fn cue_loop(app: AppHandle, play_on_start: bool) {
    // Rounds played while the app was closed come in first, so they are the
    // baseline: they never chime, and `--play` knows whether today is done.
    if let Err(e) = crate::aimpro::import_aimpro_runs(app.clone()) {
        eprintln!("[aimpro] boot import failed: {e}");
    }
    if play_on_start {
        let _ = play_valorant_inner(&app);
    }
    {
        let state: State<AppState> = app.state();
        let records = loop_state::with_facts(&state, |f| f.record_ids.clone());
        *state.seen_record_ids.lock().unwrap() = records;
    }
    loop {
        std::thread::sleep(Duration::from_secs(2));
        run_cue_tick(&app);
    }
}

fn run_cue_tick(app: &AppHandle) {
    let snapshot = snapshot_processes();
    let (settings, day_key, active_ms) = {
        let state: State<AppState> = app.state();
        let settings = state.loop_settings.lock().unwrap().clone();
        let (day_key, active_ms) = loop_state::active_today(&state);
        (settings, day_key, active_ms)
    };
    let inputs = CueInputs {
        riot_running: snapshot.riot_running,
        valorant_running: snapshot.valorant_running,
        aimpro_running: snapshot.aimpro_running,
        aimpro_running_path: snapshot.aimpro_path.clone(),
        aimpro_remembered_path: settings.aimpro_path.clone(),
        active_ms_today: active_ms,
        target_ms: settings.target_ms(),
        day_key: day_key.clone(),
        now_ms: chrono::Utc::now().timestamp_millis(),
        cue_enabled: settings.cue_enabled,
        sound_enabled: settings.sound_enabled,
        asked_before: settings.asked_before.clone(),
        asked_after: settings.asked_after.clone(),
        asked_play: settings.asked_play.clone(),
    };
    let prompt_before = {
        let state: State<AppState> = app.state();
        let p = state.cue_state.lock().unwrap().prompt;
        p
    };
    let (actions, asked_play) = {
        let state: State<AppState> = app.state();
        let mut cue = state.cue_state.lock().unwrap();
        (cue.step(&inputs), cue.play_asked_day.clone())
    };
    if asked_play != settings.asked_play {
        persist_settings(app, |s| s.asked_play = asked_play);
    }
    if snapshot.valorant_running {
        close_prompt_window(app); // also a leftover failure notice
    }
    for action in &actions {
        match action {
            CueAction::AskTrain(source) => {
                let prompt = PromptInfo::Train { source: *source };
                show_prompt_window(app, prompt, &day_key);
                // Persist "asked today" (per kind) so it never re-asks.
                match source {
                    TrainSource::After => {
                        persist_settings(app, |s| s.asked_after = Some(day_key.clone()))
                    }
                    _ => persist_settings(app, |s| s.asked_before = Some(day_key.clone())),
                }
            }
            CueAction::AskPlay => {
                show_prompt_window(app, PromptInfo::Play, &day_key);
            }
            CueAction::ClosePrompt => close_prompt_window(app),
            CueAction::CloseAimpro => request_close_pids(&snapshot.aimpro_pids),
            CueAction::RememberAimproPath(path) => {
                let path = path.clone();
                persist_settings(app, |s| s.aimpro_path = Some(path));
            }
            CueAction::Chime(kind) => maybe_play_chime(app, *kind, &snapshot),
            CueAction::StatusChanged => {}
        }
    }
    // Prompt closed by the machine itself: 45 s timeout, or blocked because
    // the game started while it was open.
    if prompt_before.is_some() && actions.contains(&CueAction::ClosePrompt) {
        let answer = if snapshot.valorant_running { "blocked" } else { "timeout" };
        finalize_prompt_log(app, answer);
        // They asked for the game and did not answer: give them the game.
        if answer == "timeout" && prompt_before == Some(PromptInfo::Train { source: TrainSource::Entry }) {
            let app = app.clone();
            std::thread::spawn(move || open_valorant_inner(&app));
        }
    }
    // Record chimes: new record sessions vs the boot baseline; at most one
    // per 60 s, only when sound is on and the game is not running.
    {
        let state: State<AppState> = app.state();
        let current = loop_state::with_facts(&state, |f| f.record_ids.clone());
        let mut seen = state.seen_record_ids.lock().unwrap();
        let fresh: Vec<String> = current.difference(&*seen).cloned().collect();
        for id in current {
            seen.insert(id);
        }
        drop(seen);
        if !fresh.is_empty() && !snapshot.valorant_running {
            let now = chrono::Utc::now().timestamp_millis();
            let mut last = state.last_record_chime_ms.lock().unwrap();
            if now - *last >= RECORD_CHIME_MIN_GAP_MS {
                *last = now;
                drop(last);
                maybe_play_chime(app, ChimeKind::Record, &snapshot);
            }
        }
    }
    // Same scene for 90 s in a row: one short sound, unless this very round
    // already chimed for something better.
    {
        let state: State<AppState> = app.state();
        let streak = loop_state::scene_streak_today(&state);
        let due = state.cue_state.lock().unwrap().scene_change_due(streak, snapshot.aimpro_running);
        let chimed = actions.iter().any(|a| matches!(a, CueAction::Chime(_)));
        if due && !chimed {
            maybe_play_chime(app, ChimeKind::ChangeScene, &snapshot);
        }
    }
    refresh_status_with(app, snapshot);
}

fn persist_settings(app: &AppHandle, f: impl FnOnce(&mut LoopSettings)) {
    let state: State<AppState> = app.state();
    let updated = {
        let mut s = state.loop_settings.lock().unwrap();
        f(&mut s);
        s.clone()
    };
    if let Ok(dir) = storage::data_dir(app) {
        let _ = loop_state::save_loop_settings_at(&dir, &updated);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::loop_state::COUNTED_DAY_MS;

    fn inputs() -> CueInputs {
        CueInputs {
            riot_running: false,
            valorant_running: false,
            aimpro_running: false,
            aimpro_running_path: None,
            aimpro_remembered_path: None,
            active_ms_today: 0,
            target_ms: 180_000,
            day_key: "2026-12-13".into(),
            now_ms: 1_000_000,
            cue_enabled: true,
            sound_enabled: true,
            asked_before: None,
            asked_after: None,
            asked_play: None,
        }
    }

    #[test]
    fn change_scene_chimes_once_per_streak_and_never_for_old_rounds() {
        let mut c = CueState::default();
        assert!(!c.scene_change_due(300_000, true), "stored before startup is the baseline");
        assert!(!c.scene_change_due(300_000, true));
        assert!(!c.scene_change_due(20_000, true), "new scene");
        assert!(!c.scene_change_due(89_999, true));
        assert!(c.scene_change_due(95_000, true));
        assert!(!c.scene_change_due(140_000, true), "once per streak");
        assert!(!c.scene_change_due(10_000, true));
        assert!(!c.scene_change_due(120_000, false), "AimPro is closed");
    }

    #[test]
    fn the_game_appearing_next_to_aimpro_asks_aimpro_to_close_once() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.aimpro_running = true;
        assert!(!st.step(&inp).contains(&CueAction::CloseAimpro));
        inp.valorant_running = true;
        assert!(st.step(&inp).contains(&CueAction::CloseAimpro));
        assert!(!st.step(&inp).contains(&CueAction::CloseAimpro));
        inp.cue_enabled = false;
        assert!(!CueState::default().step(&inp).contains(&CueAction::CloseAimpro));
    }

    #[test]
    fn the_client_window_coming_back_after_a_match_is_not_a_before() {
        for same_tick in [true, false] {
            let mut st = CueState::default();
            let mut inp = inputs();
            inp.valorant_running = true;
            st.step(&inp);
            inp.valorant_running = false;
            inp.riot_running = same_tick;
            inp.now_ms += 2_000;
            let a = st.step(&inp);
            assert!(a.contains(&CueAction::AskTrain(TrainSource::After)), "{a:?}");
            // Answered "not today"; the client opens its window later.
            st.prompt = None;
            inp.asked_after = Some(inp.day_key.clone());
            inp.riot_running = !same_tick;
            inp.now_ms += 2_000;
            st.step(&inp);
            inp.riot_running = true;
            inp.now_ms += 2_000;
            assert!(!st.step(&inp).contains(&CueAction::AskTrain(TrainSource::Riot)));
        }
    }

    #[test]
    fn the_play_offer_is_not_repeated_after_a_restart() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.asked_play = Some(inp.day_key.clone());
        inp.aimpro_running = true;
        inp.active_ms_today = 180_000;
        st.step(&inp);
        inp.aimpro_running = false;
        inp.now_ms += 2_000;
        assert!(!st.step(&inp).contains(&CueAction::AskPlay));
    }

    #[test]
    fn ask_train_on_riot_edge_only_once() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.riot_running = true;
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::AskTrain(TrainSource::Riot)), "{a:?}");
        assert_eq!(st.prompt, Some(PromptInfo::Train { source: TrainSource::Riot }));
        // Same edge held: no second ask.
        inp.now_ms += 2_000;
        let a = st.step(&inp);
        assert!(!a.iter().any(|x| matches!(x, CueAction::AskTrain(_))));
    }

    #[test]
    fn ask_train_at_startup_with_riot_already_open() {
        let mut st = CueState {
            riot_prev: true, // snapshot taken before the first step
            ..Default::default()
        };
        let mut inp = inputs();
        inp.riot_running = true;
        assert!(st.step(&inp).contains(&CueAction::AskTrain(TrainSource::Riot)));
    }

    #[test]
    fn no_ask_train_when_counted_asked_disabled_or_aimpro_running() {
        let asked = |a: Vec<CueAction>| a.iter().any(|x| matches!(x, CueAction::AskTrain(_)));
        let mut inp = inputs();
        inp.riot_running = true;
        inp.active_ms_today = COUNTED_DAY_MS;
        assert!(!asked(CueState::default().step(&inp)));

        let mut inp = inputs();
        inp.riot_running = true;
        inp.asked_before = Some("2026-12-13".into());
        assert!(!asked(CueState::default().step(&inp)));

        let mut inp = inputs();
        inp.riot_running = true;
        inp.cue_enabled = false;
        assert!(!asked(CueState::default().step(&inp)));

        let mut inp = inputs();
        inp.riot_running = true;
        inp.aimpro_running = true;
        assert!(!asked(CueState::default().step(&inp)));
    }

    #[test]
    fn ask_train_after_valorant_exits_when_today_not_counted() {
        let mut st = CueState::default();
        // Game running tick.
        let mut inp = inputs();
        inp.valorant_running = true;
        st.step(&inp);
        // Game exits, today not counted -> AFTER prompt, once.
        inp.valorant_running = false;
        inp.now_ms += 2_000;
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::AskTrain(TrainSource::After)), "{a:?}");
        assert_eq!(st.prompt, Some(PromptInfo::Train { source: TrainSource::After }));
        // Held state: no second AFTER.
        inp.now_ms += 2_000;
        assert!(!st.step(&inp).contains(&CueAction::AskTrain(TrainSource::After)));
    }

    #[test]
    fn asked_before_does_not_block_after_and_vice_versa() {
        // AFTER fires even though a BEFORE prompt was asked today.
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.asked_before = Some("2026-12-13".into());
        inp.valorant_running = true;
        st.step(&inp);
        inp.valorant_running = false;
        inp.now_ms += 2_000;
        assert!(st.step(&inp).contains(&CueAction::AskTrain(TrainSource::After)));

        // Riot BEFORE fires even though an AFTER prompt was asked today.
        let mut inp = inputs();
        inp.asked_after = Some("2026-12-13".into());
        inp.riot_running = true;
        assert!(CueState::default().step(&inp).contains(&CueAction::AskTrain(TrainSource::Riot)));
    }

    #[test]
    fn no_ask_play_after_an_after_prompt_today() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.aimpro_running = true;
        inp.asked_after = Some("2026-12-13".into());
        st.step(&inp);
        inp.aimpro_running = false;
        inp.active_ms_today = 180_000;
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::Chime(ChimeKind::TargetReached)));
        assert!(!a.contains(&CueAction::AskPlay));
    }

    #[test]
    fn valorant_running_suppresses_everything_and_closes_prompt() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.riot_running = true;
        assert!(st.step(&inp).contains(&CueAction::AskTrain(TrainSource::Riot)));
        inp.valorant_running = true;
        inp.now_ms += 2_000;
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::ClosePrompt));
        assert_eq!(st.prompt, None);
    }

    #[test]
    fn prompt_expires_after_45_seconds() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.riot_running = true;
        st.step(&inp);
        inp.now_ms += PROMPT_TIMEOUT_MS - 1;
        assert!(!st.step(&inp).contains(&CueAction::ClosePrompt));
        inp.now_ms += 1;
        assert!(st.step(&inp).contains(&CueAction::ClosePrompt));
        assert_eq!(st.prompt, None);
    }

    #[test]
    fn what_was_already_played_at_startup_never_chimes() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.active_ms_today = 400_000;
        assert_eq!(st.step(&inp), vec![CueAction::StatusChanged]);
    }

    #[test]
    fn chime_day_counted_on_crossing_only() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.active_ms_today = COUNTED_DAY_MS - 1;
        assert!(!st.step(&inp).contains(&CueAction::Chime(ChimeKind::DayCounted)));
        inp.active_ms_today = COUNTED_DAY_MS;
        assert!(st.step(&inp).contains(&CueAction::Chime(ChimeKind::DayCounted)));
        inp.active_ms_today += 1_000;
        assert!(!st.step(&inp).contains(&CueAction::Chime(ChimeKind::DayCounted)));
    }

    #[test]
    fn ask_play_waits_for_aimpro_to_close_and_asks_once() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.aimpro_running = true;
        inp.aimpro_running_path = Some(r"C:\AimPro.exe".into());
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::RememberAimproPath(r"C:\AimPro.exe".into())));
        inp.aimpro_remembered_path = inp.aimpro_running_path.clone();
        // Target reached while playing: a chime, never a window over the round.
        inp.active_ms_today = 180_000;
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::Chime(ChimeKind::TargetReached)));
        assert!(!a.contains(&CueAction::AskPlay));
        // AimPro closed: now it asks, once.
        inp.aimpro_running = false;
        inp.now_ms += 2_000;
        assert!(st.step(&inp).contains(&CueAction::AskPlay));
        assert_eq!(st.prompt, Some(PromptInfo::Play));
        inp.now_ms += 2_000;
        assert!(!st.step(&inp).contains(&CueAction::AskPlay));
    }

    #[test]
    fn ask_play_waits_for_the_last_round_to_import_but_not_forever() {
        for (delay_ms, expected) in [(4_000, true), (60_000, false)] {
            let mut st = CueState::default();
            let mut inp = inputs();
            inp.aimpro_running = true;
            st.step(&inp);
            inp.aimpro_running = false;
            assert!(!st.step(&inp).contains(&CueAction::AskPlay), "nothing played yet");
            inp.now_ms += delay_ms;
            inp.active_ms_today = COUNTED_DAY_MS;
            assert_eq!(st.step(&inp).contains(&CueAction::AskPlay), expected);
        }
    }

    #[test]
    fn no_ask_play_when_the_time_came_from_another_trainer() {
        let mut st = CueState::default();
        let mut inp = inputs();
        st.step(&inp);
        inp.active_ms_today = 180_000;
        let a = st.step(&inp);
        assert!(a.contains(&CueAction::Chime(ChimeKind::TargetReached)));
        assert!(!a.contains(&CueAction::AskPlay));
    }

    #[test]
    fn day_rollover_resets_crossing_and_engagement() {
        let mut st = CueState::default();
        let mut inp = inputs();
        inp.aimpro_running = true;
        inp.active_ms_today = 200_000;
        st.step(&inp);
        inp.day_key = "2026-12-14".into();
        inp.aimpro_running = false;
        inp.active_ms_today = 0;
        let a = st.step(&inp);
        assert!(!a.contains(&CueAction::AskPlay));
        assert_eq!(st.prev_active_ms, 0);
        assert_eq!(st.play_asked_day, None);
    }

    #[test]
    fn cue_log_append_caps_at_1000_and_roundtrips() {
        let dir = std::env::temp_dir().join(format!(
            "cue-log-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(load_cue_log_at(&dir).is_empty());
        // Seed a full log in one write, then append past the cap.
        let seed: Vec<CueLogEntry> = (0..CUE_LOG_CAP as i64)
            .map(|i| CueLogEntry {
                at_ms: i,
                day_key: "2026-12-13".into(),
                kind: "train".into(),
                source: Some("riot".into()),
                answer: "later".into(),
            })
            .collect();
        std::fs::write(
            dir.join(CUE_LOG_FILE),
            serde_json::to_vec_pretty(&seed).unwrap(),
        )
        .unwrap();
        for i in CUE_LOG_CAP as i64..(CUE_LOG_CAP + 5) as i64 {
            append_cue_log_at(
                &dir,
                CueLogEntry {
                    at_ms: i,
                    day_key: "2026-12-13".into(),
                    kind: "train".into(),
                    source: Some("riot".into()),
                    answer: "later".into(),
                },
            )
            .unwrap();
        }
        let log = load_cue_log_at(&dir);
        assert_eq!(log.len(), CUE_LOG_CAP);
        assert_eq!(log[0].at_ms, 5, "oldest entries are dropped");
        assert_eq!(log.last().unwrap().at_ms, (CUE_LOG_CAP + 4) as i64);
        let v: serde_json::Value = serde_json::to_value(&log[0]).unwrap();
        assert_eq!(v["atMs"], 5);
        assert_eq!(v["source"], "riot");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chime_wav_is_quiet_pcm() {
        let bytes = wav_bytes(&[(660.0, 0.18)]);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        let data_len = u32::from_le_bytes(bytes[40..44].try_into().unwrap()) as usize;
        let mut peak = 0i32;
        for i in (44..44 + data_len).step_by(2) {
            let v = i16::from_le_bytes([bytes[i], bytes[i + 1]]) as i32;
            peak = peak.max(v.abs());
        }
        // -18 dBFS ≈ 0.126 * 32767 ≈ 4128, allow envelope headroom.
        assert!(peak > 3_000 && peak < 5_000, "peak {peak}");
    }
}
