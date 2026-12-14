//! Fonte única de dados (Plano 02): o Rust é o dono do `AppData`.
//!
//! Este módulo é PURO (sem tipos do tauri) para ser testável fora do app:
//! - `DataCore`: `RwLock<AppData>` + revisão atômica; toda mutação passa por `mutate`.
//! - funções de mutação simples (`create_task`, `add_run`, `add_runs_batch`, ...);
//! - `Persister`: thread com debounce que grava o snapshot via um `writer` injetado.
//!
//! A cola com o tauri (comandos, eventos `app_data_changed` / `run_recorded`) fica em
//! `data_commands.rs`.
//!
//! Erros são CÓDIGOS curtos ("empty_name", "task_not_found", ...), nunca frases.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

use crate::model::{
    AppData, GamePlaylist, KovaakRun, Playlist, PlaylistItem, Session, Task, DEFAULT_CATEGORY,
    DEFAULT_SUBCATEGORY, MAX_INTENT_CUE_CHARS,
};
use crate::watcher::unique_id;

pub const ERR_EMPTY_NAME: &str = "empty_name";
pub const ERR_TASK_NOT_FOUND: &str = "task_not_found";
pub const ERR_SESSION_NOT_FOUND: &str = "session_not_found";
pub const ERR_PLAYLIST_NOT_FOUND: &str = "playlist_not_found";
pub const ERR_INVALID_PAYLOAD: &str = "invalid_payload";

/// Silêncio (sem novas mutações) antes de gravar em disco.
pub const PERSIST_DEBOUNCE: Duration = Duration::from_millis(400);

// ---------------------------------------------------------------------------
// Núcleo
// ---------------------------------------------------------------------------

pub struct DataCore {
    data: RwLock<AppData>,
    revision: AtomicU64,
}

impl DataCore {
    pub fn new(data: AppData) -> Self {
        Self {
            data: RwLock::new(data),
            revision: AtomicU64::new(0),
        }
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    /// Reads under the lock without cloning the whole store.
    pub fn read<R>(&self, f: impl FnOnce(&AppData) -> R) -> R {
        f(&self.data.read().unwrap_or_else(|e| e.into_inner()))
    }

    /// Cópia consistente `(revisão, dados)`: a revisão só muda com o lock de escrita,
    /// então lida sob o lock de leitura sempre corresponde aos dados clonados.
    pub fn snapshot(&self) -> (u64, AppData) {
        let guard = self.data.read().unwrap_or_else(|e| e.into_inner());
        (self.revision.load(Ordering::SeqCst), guard.clone())
    }

    /// Aplica `f` sob o lock de escrita. Se `f` devolver `Ok`, incrementa a revisão e
    /// devolve `(resultado, revisão, snapshot)`. Se devolver `Err`, nada muda de revisão
    /// (por isso `f` deve validar ANTES de mutar).
    pub fn mutate<R>(
        &self,
        f: impl FnOnce(&mut AppData) -> Result<R, String>,
    ) -> Result<(R, u64, AppData), String> {
        let mut guard = self.data.write().unwrap_or_else(|e| e.into_inner());
        let result = f(&mut guard)?;
        let rev = self.revision.fetch_add(1, Ordering::SeqCst) + 1;
        Ok((result, rev, guard.clone()))
    }

    /// Como `mutate`, mas `f` devolve `Ok(None)` quando não houve mudança: nesse caso a
    /// revisão não é incrementada e nada é devolvido.
    pub fn mutate_opt<R>(
        &self,
        f: impl FnOnce(&mut AppData) -> Result<Option<R>, String>,
    ) -> Result<Option<(R, u64, AppData)>, String> {
        let mut guard = self.data.write().unwrap_or_else(|e| e.into_inner());
        match f(&mut guard)? {
            Some(result) => {
                let rev = self.revision.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(Some((result, rev, guard.clone())))
            }
            None => Ok(None),
        }
    }
}

// ---------------------------------------------------------------------------
// Mutações (puras sobre &mut AppData)
// ---------------------------------------------------------------------------

fn find_task_mut<'a>(data: &'a mut AppData, task_id: &str) -> Result<&'a mut Task, String> {
    data.tasks
        .iter_mut()
        .find(|t| t.id == task_id)
        .ok_or_else(|| ERR_TASK_NOT_FOUND.to_string())
}

/// Cria a tarefa e a torna ativa. Devolve o id.
pub fn create_task(
    data: &mut AppData,
    name: &str,
    category: &str,
    subcategory: &str,
) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ERR_EMPTY_NAME.to_string());
    }
    let category = category.trim();
    let subcategory = subcategory.trim();
    let task = Task {
        id: unique_id("task"),
        name: name.to_string(),
        category: if category.is_empty() { DEFAULT_CATEGORY } else { category }.to_string(),
        subcategory: if subcategory.is_empty() { DEFAULT_SUBCATEGORY } else { subcategory }
            .to_string(),
        sessions: Vec::new(),
        intent_cue: None,
        source: None,
        scenario_key: None,
    };
    let id = task.id.clone();
    data.active_task_id = Some(id.clone());
    data.tasks.push(task);
    Ok(id)
}

pub fn update_task_meta(
    data: &mut AppData,
    task_id: &str,
    name: Option<&str>,
    category: Option<&str>,
    subcategory: Option<&str>,
    intent_cue: Option<&str>,
) -> Result<(), String> {
    // valida tudo antes de mutar
    let new_name = match name {
        Some(n) => {
            let n = n.trim();
            if n.is_empty() {
                return Err(ERR_EMPTY_NAME.to_string());
            }
            Some(n.to_string())
        }
        None => None,
    };
    let task = find_task_mut(data, task_id)?;
    if let Some(n) = new_name {
        task.name = n;
    }
    if let Some(c) = category {
        task.category = c.trim().to_string();
    }
    if let Some(s) = subcategory {
        task.subcategory = s.trim().to_string();
    }
    if let Some(c) = intent_cue {
        let c: String = c.trim().chars().take(MAX_INTENT_CUE_CHARS).collect();
        let c = c.trim_end().to_string();
        task.intent_cue = if c.is_empty() { None } else { Some(c) };
    }
    Ok(())
}

/// Define o foco da sessão: `Some("on"|"auto")` ou `None` (limpa).
pub fn set_session_focus(
    data: &mut AppData,
    task_id: &str,
    session_id: &str,
    focus: Option<&str>,
) -> Result<(), String> {
    let focus = match focus {
        None => None,
        Some("on") => Some("on".to_string()),
        Some("auto") => Some("auto".to_string()),
        Some(_) => return Err(ERR_INVALID_PAYLOAD.to_string()),
    };
    let task = find_task_mut(data, task_id)?;
    let session = task
        .sessions
        .iter_mut()
        .find(|s| s.id == session_id)
        .ok_or_else(|| ERR_SESSION_NOT_FOUND.to_string())?;
    session.focus = focus;
    Ok(())
}

/// Remove a tarefa. Se era a ativa, a primeira restante passa a ser a ativa.
pub fn delete_task(data: &mut AppData, task_id: &str) -> Result<(), String> {
    let idx = data
        .tasks
        .iter()
        .position(|t| t.id == task_id)
        .ok_or_else(|| ERR_TASK_NOT_FOUND.to_string())?;
    data.tasks.remove(idx);
    if data.active_task_id.as_deref() == Some(task_id) {
        data.active_task_id = data.tasks.first().map(|t| t.id.clone());
    }
    Ok(())
}

pub fn set_active_task(data: &mut AppData, task_id: Option<&str>) -> Result<(), String> {
    match task_id {
        Some(id) => {
            if !data.tasks.iter().any(|t| t.id == id) {
                return Err(ERR_TASK_NOT_FOUND.to_string());
            }
            data.active_task_id = Some(id.to_string());
        }
        None => data.active_task_id = None,
    }
    Ok(())
}

/// Adiciona uma sessão manual por score. Devolve os ids criados.
pub fn add_manual_sessions(
    data: &mut AppData,
    task_id: &str,
    date: &str,
    sens_cm: f64,
    scores: &[f64],
) -> Result<Vec<String>, String> {
    if date.trim().is_empty()
        || !sens_cm.is_finite()
        || sens_cm <= 0.0
        || scores.is_empty()
        || scores.iter().any(|s| !s.is_finite() || *s <= 0.0)
    {
        return Err(ERR_INVALID_PAYLOAD.to_string());
    }
    let task = find_task_mut(data, task_id)?;
    let mut ids = Vec::with_capacity(scores.len());
    for score in scores {
        let id = unique_id("sess");
        task.sessions.push(Session {
            id: id.clone(),
            date: date.trim().to_string(),
            sens: sens_cm,
            pb: *score,
            threshold: 0.0,
            source_file: None,
            ..Default::default()
        });
        ids.push(id);
    }
    Ok(ids)
}

pub fn delete_session(data: &mut AppData, task_id: &str, session_id: &str) -> Result<(), String> {
    let task = find_task_mut(data, task_id)?;
    let idx = task
        .sessions
        .iter()
        .position(|s| s.id == session_id)
        .ok_or_else(|| ERR_SESSION_NOT_FOUND.to_string())?;
    task.sessions.remove(idx);
    Ok(())
}

/// Insere ou substitui (por id) a playlist. Id/`createdAt`/ids de itens vazios são gerados
/// aqui. Devolve o id da playlist.
pub fn upsert_playlist(data: &mut AppData, mut playlist: Playlist) -> Result<String, String> {
    playlist.name = playlist.name.trim().to_string();
    if playlist.name.is_empty() {
        return Err(ERR_EMPTY_NAME.to_string());
    }
    if playlist.id.trim().is_empty() {
        playlist.id = unique_id("pl");
    }
    if playlist.created_at.trim().is_empty() {
        playlist.created_at = chrono::Utc::now().to_rfc3339();
    }
    if playlist.source.trim().is_empty() {
        playlist.source = crate::model::default_playlist_source();
    }
    for item in &mut playlist.items {
        if item.id.trim().is_empty() {
            item.id = unique_id("item");
        }
    }
    let id = playlist.id.clone();
    match data.playlists.iter_mut().find(|p| p.id == id) {
        Some(existing) => *existing = playlist,
        None => data.playlists.push(playlist),
    }
    Ok(id)
}

pub fn delete_playlist(data: &mut AppData, playlist_id: &str) -> Result<(), String> {
    let idx = data
        .playlists
        .iter()
        .position(|p| p.id == playlist_id)
        .ok_or_else(|| ERR_PLAYLIST_NOT_FOUND.to_string())?;
    data.playlists.remove(idx);
    Ok(())
}

/// Substitui todos os dados (demo / limpar / importar). Corrige ids duplicados e uma
/// `activeTaskId` que aponte para uma tarefa inexistente.
pub fn replace_all(data: &mut AppData, mut new_data: AppData) {
    crate::storage::sanitize_app_data(&mut new_data);
    let active_ok = new_data
        .active_task_id
        .as_deref()
        .is_some_and(|id| new_data.tasks.iter().any(|t| t.id == id));
    if !active_ok {
        new_data.active_task_id = new_data.tasks.first().map(|t| t.id.clone());
    }
    *data = new_data;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutcome {
    pub task_id: String,
    pub session_id: String,
    pub is_new_task: bool,
}

/// Sessions store local wall-clock time without an offset. Central run files
/// carry UTC instants, so those are converted; other trainers already write local time.
/// The stored time is when the round ended (start + duration): the game day is
/// decided by the end, which matters for a round that crosses the 04:00 rollover.
fn session_wall_time(run: &KovaakRun) -> String {
    if run.scenario_key.is_some() {
        if let Ok(instant) = chrono::DateTime::parse_from_rfc3339(run.datetime.trim()) {
            let duration_ms = (run.stats.fight_time.unwrap_or(0.0).max(0.0) * 1000.0) as i64;
            let ended = instant + chrono::Duration::milliseconds(duration_ms.min(86_400_000));
            return ended.with_timezone(&chrono::Local).format("%Y-%m-%dT%H:%M:%S").to_string();
        }
    }
    run.datetime.clone()
}

fn session_from_run(run: &KovaakRun) -> Session {
    let wall_time = session_wall_time(run);
    Session {
        id: unique_id("sess"),
        date: wall_time.get(..10).unwrap_or("").to_string(),
        sens: run.sens,
        pb: run.score,
        threshold: 0.0,
        source_file: Some(run.source_file.clone()),
        datetime: wall_time.get(..19).map(str::to_string),
        game: (!run.game.is_empty()).then(|| run.game.clone()),
        fov: (run.fov > 0.0).then_some(run.fov),
        shots: run.stats.shots,
        hits: run.stats.hits,
        accuracy: run.stats.accuracy,
        kills: run.stats.kills,
        avg_ttk: run.stats.avg_ttk,
        damage_done: run.stats.damage_done,
        damage_possible: run.stats.damage_possible,
        fight_time: run.stats.fight_time,
        pause_count: run.stats.pause_count,
        pause_duration: run.stats.pause_duration,
        avg_fps: run.stats.avg_fps,
        game_version: run.stats.game_version.clone(),
        hash: run.stats.hash.clone(),
        dpi: run.stats.dpi,
        sens_role: run.sens_role.clone(),
        roll_center_cm: run.roll_center_cm,
        lattice_k: run.lattice_k,
        run_mode: run.run_mode.clone(),
        scenario_key: run.scenario_key.clone(),
        run_completed: run.completed,
        presented: run.stats.presented,
        clean_hits: run.stats.clean_hits,
        aim_misses: run.stats.aim_misses,
        movement_misses: run.stats.movement_misses,
        timeouts: run.stats.timeouts,
        ad_presented: run.stats.ad_presented,
        ad_clean_hits: run.stats.ad_clean_hits,
        da_presented: run.stats.da_presented,
        da_clean_hits: run.stats.da_clean_hits,
        median_reversal_to_shot_ms: run.stats.median_reversal_to_shot_ms,
        overlaps: run.stats.overlaps,
        p1_fps: run.stats.p1_fps,
        in_game_sens: run.stats.in_game_sens,
        first_shots: run.stats.first_shots,
        first_shot_hits: run.stats.first_shot_hits,
        first_shots_known: run.stats.first_shots_known,
        first_shot_hits_known: run.stats.first_shot_hits_known,
        steady_first_shots: run.stats.steady_first_shots,
        steady_first_shot_hits: run.stats.steady_first_shot_hits,
        ..Default::default()
    }
}

/// Scenario identity match between a stored task and an incoming run.
/// Central runs (with `scenario_key`) match only by (trainer=`game`, key) —
/// never by display name — so they cannot merge with a same-named KovaaK's
/// or Aim Lab scenario. Legacy runs match by name only against legacy tasks.
fn task_matches_run(task: &Task, run: &KovaakRun) -> bool {
    match &run.scenario_key {
        Some(key) => {
            task.scenario_key.as_deref() == Some(key.trim())
                && task.source.as_deref() == Some(run.game.trim())
        }
        None => {
            task.scenario_key.is_none()
                && task.name.trim().eq_ignore_ascii_case(run.scenario.trim())
        }
    }
}

fn norm_scenario_key(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

/// Content fingerprint for `dedupe_by_content` runs (scenario + score +
/// datetime truncated to seconds + sens). Lets an import recognise runs
/// stored under older index-based keys (e.g. Aim Lab CSV `CSV_file_index`).
fn content_fingerprint(scenario: &str, score: f64, datetime: &str, sens: f64) -> String {
    let dt = if datetime.len() >= 19 { &datetime[..19] } else { datetime };
    format!(
        "{}|{:x}|{}|{:x}",
        norm_scenario_key(scenario),
        score.to_bits(),
        dt,
        sens.to_bits()
    )
}

fn session_content_fingerprint(task_name: &str, session: &Session) -> String {
    let dt = session.datetime.as_deref().unwrap_or(&session.date);
    content_fingerprint(task_name, session.pb, dt, session.sens)
}

fn date_only(s: &str) -> &str {
    s.get(..10).unwrap_or(s)
}

/// Date-only fingerprint, ONLY for stored sessions with no datetime (legacy
/// rows): scenario + score + sens + calendar day. An incoming run carries a
/// full timestamp, so the full fingerprint can never match those rows.
fn session_date_only_fingerprint(task_name: &str, session: &Session) -> Option<String> {
    if session.datetime.as_deref().is_some_and(|d| !d.is_empty()) {
        return None;
    }
    if session.date.is_empty() {
        return None;
    }
    Some(content_fingerprint(task_name, session.pb, date_only(&session.date), session.sens))
}

fn run_date_only_fingerprint(run: &KovaakRun) -> String {
    content_fingerprint(&run.scenario, run.score, date_only(&run.datetime), run.sens)
}

/// Index of an existing session matching `run` by primary key, legacy alias,
/// or (when flagged) content fingerprint. Returns `(task idx, session idx)`.
fn find_existing_run(data: &AppData, run: &KovaakRun) -> Option<(usize, usize)> {
    let fingerprint = run.dedupe_by_content.then(|| {
        content_fingerprint(&run.scenario, run.score, &run.datetime, run.sens)
    });
    let date_fingerprint = run.dedupe_by_content.then(|| run_date_only_fingerprint(run));
    for (ti, task) in data.tasks.iter().enumerate() {
        for (si, session) in task.sessions.iter().enumerate() {
            if let Some(sf) = session.source_file.as_deref() {
                if sf == run.source_file || run.source_file_aliases.iter().any(|a| a == sf) {
                    return Some((ti, si));
                }
            }
            if let Some(fp) = &fingerprint {
                if *fp == session_content_fingerprint(&task.name, session) {
                    return Some((ti, si));
                }
            }
            if let Some(fp) = &date_fingerprint {
                if session_date_only_fingerprint(&task.name, session).as_ref() == Some(fp) {
                    return Some((ti, si));
                }
            }
        }
    }
    None
}

fn task_identity_key(source: Option<&str>, scenario_key: Option<&str>, name: &str) -> String {
    match scenario_key {
        Some(key) => format!("id:{}|{}", source.unwrap_or("").trim(), key.trim()),
        None => format!("name:{}", name.trim().to_ascii_lowercase()),
    }
}

fn new_task_for_run(run: &KovaakRun, session: Session) -> Task {
    Task {
        id: unique_id("task"),
        name: run.scenario.clone(),
        category: DEFAULT_CATEGORY.to_string(),
        subcategory: DEFAULT_SUBCATEGORY.to_string(),
        sessions: vec![session],
        intent_cue: None,
        // Identity only for central-aim-run runs; legacy tasks stay None.
        source: run
            .scenario_key
            .as_ref()
            .map(|_| run.game.trim().to_string())
            .filter(|g| !g.is_empty()),
        scenario_key: run.scenario_key.as_ref().map(|k| k.trim().to_string()),
    }
}

/// Run ao vivo. Dedupe por `source_file` DENTRO do lock: devolve `None` se já existe.
/// Tarefa nova (ou nenhuma ativa) passa a ser a ativa, como o front fazia antes.
pub fn add_run(data: &mut AppData, run: &KovaakRun) -> Option<RunOutcome> {
    if find_existing_run(data, run).is_some() {
        return None;
    }

    let session = session_from_run(run);
    let session_id = session.id.clone();

    if let Some(task) = data
        .tasks
        .iter_mut()
        .find(|t| task_matches_run(t, run))
    {
        task.sessions.push(session);
        let task_id = task.id.clone();
        if data.active_task_id.is_none() {
            data.active_task_id = Some(task_id.clone());
        }
        return Some(RunOutcome { task_id, session_id, is_new_task: false });
    }

    let task = new_task_for_run(run, session);
    let task_id = task.id.clone();
    data.active_task_id = Some(task_id.clone());
    data.tasks.push(task);
    Some(RunOutcome { task_id, session_id, is_new_task: true })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BatchOutcome {
    pub new: usize,
    pub skipped: usize,
}

/// Importa um lote. O índice `source_file -> (tarefa, sessão)` e `nome -> tarefa` é
/// construído UMA vez (O(sessões + runs), antes era O(runs × sessões)).
///
/// Para run cujo `source_file` já existe, `fix_existing(sessão, run)` pode corrigir a
/// sessão (ex.: sens); se devolver `true` conta como `new`, senão como `skipped`.
/// Não ativa tarefa nova, exceto quando nenhuma está ativa.
pub fn add_runs_batch(
    data: &mut AppData,
    runs: &[KovaakRun],
    mut fix_existing: impl FnMut(&mut Session, &KovaakRun) -> bool,
) -> BatchOutcome {
    let mut by_source: HashMap<String, (usize, usize)> = HashMap::new();
    let mut by_content: HashMap<String, (usize, usize)> = HashMap::new();
    // Legacy stored sessions without datetime, by date-only fingerprint.
    // Each entry is consumed at most once per batch (pop_front), so distinct
    // same-day runs are not collapsed beyond the stored legacy count.
    let mut by_date_content: HashMap<String, VecDeque<(usize, usize)>> = HashMap::new();
    // Identity index: legacy tasks by normalized name, central tasks only by
    // (source, scenarioKey) — see task_matches_run.
    let mut by_name: HashMap<String, usize> = HashMap::new();
    for (ti, task) in data.tasks.iter().enumerate() {
        let id_key = task_identity_key(task.source.as_deref(), task.scenario_key.as_deref(), &task.name);
        by_name.entry(id_key).or_insert(ti);
        for (si, session) in task.sessions.iter().enumerate() {
            if let Some(sf) = &session.source_file {
                by_source.entry(sf.clone()).or_insert((ti, si));
            }
            by_content
                .entry(session_content_fingerprint(&task.name, session))
                .or_insert((ti, si));
            if let Some(fp) = session_date_only_fingerprint(&task.name, session) {
                by_date_content.entry(fp).or_default().push_back((ti, si));
            }
        }
    }

    let mut out = BatchOutcome::default();
    for run in runs {
        let existing = by_source.get(&run.source_file).copied().or_else(|| {
            run.source_file_aliases
                .iter()
                .find_map(|alias| by_source.get(alias).copied())
        }).or_else(|| {
            run.dedupe_by_content.then(|| {
                content_fingerprint(&run.scenario, run.score, &run.datetime, run.sens)
            }).and_then(|fp| by_content.get(&fp).copied())
        }).or_else(|| {
            if !run.dedupe_by_content {
                return None;
            }
            let fp = run_date_only_fingerprint(run);
            by_date_content.get_mut(&fp).and_then(|q| q.pop_front())
        });
        if let Some((ti, si)) = existing {
            // Consume the matched stored session from the date-only queue too,
            // whichever path matched it, so it cannot dedupe a second run.
            let stored_fp = session_date_only_fingerprint(
                &data.tasks[ti].name.clone(),
                &data.tasks[ti].sessions[si].clone(),
            );
            if let Some(fp) = stored_fp {
                if let Some(q) = by_date_content.get_mut(&fp) {
                    q.retain(|&pos| pos != (ti, si));
                }
            }
            if fix_existing(&mut data.tasks[ti].sessions[si], run) {
                out.new += 1;
            } else {
                out.skipped += 1;
            }
            continue;
        }

        let session = session_from_run(run);
        let key = task_identity_key(
            run.scenario_key.as_ref().map(|_| run.game.trim()),
            run.scenario_key.as_deref(),
            &run.scenario,
        );
        let (ti, si) = match by_name.get(&key) {
            Some(&ti) => {
                let task = &mut data.tasks[ti];
                task.sessions.push(session);
                (ti, task.sessions.len() - 1)
            }
            None => {
                let task = new_task_for_run(run, session);
                if data.active_task_id.is_none() {
                    data.active_task_id = Some(task.id.clone());
                }
                data.tasks.push(task);
                let ti = data.tasks.len() - 1;
                by_name.insert(key, ti);
                (ti, 0)
            }
        };
        by_source.insert(run.source_file.clone(), (ti, si));
        let fp = content_fingerprint(&run.scenario, run.score, &run.datetime, run.sens);
        by_content.entry(fp).or_insert((ti, si));
        out.new += 1;
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SyncOutcome {
    /// Playlists de jogo criadas nesta sincronização.
    pub imported: usize,
    /// Playlists de jogo consideradas (KovaaK's + Aim Lab).
    pub total: usize,
}

/// Origens de playlist de jogo (`Playlist.source`). `"user"` nunca é tocada pelo sync.
pub const SOURCE_KOVAAK: &str = "kovaak";
pub const SOURCE_AIMLAB: &str = "aimlab";

/// Port de `cleanScenarioName` (src/lib/viscose.ts), mesmas regras e ordem:
/// "CsLevel.<autor>.<cenário>.<código>" -> "<cenário>" (3 partes: a do meio);
/// "CsLevel<guid>" -> o que sobra sem o prefixo; qualquer outro nome só é aparado.
pub fn clean_scenario_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("CsLevel.") {
        let parts: Vec<&str> = trimmed.split('.').collect();
        if parts.len() >= 4 {
            let middle = parts[2..parts.len() - 1].join(".");
            let middle = middle.trim();
            if !middle.is_empty() {
                return middle.to_string();
            }
        } else if parts.len() == 3 {
            let middle = parts[1].trim();
            if !middle.is_empty() {
                return middle.to_string();
            }
        }
    }
    if let Some(rest) = trimmed.strip_prefix("CsLevel") {
        let stripped = rest.trim_start_matches(['-', '_', '.']).trim();
        if !stripped.is_empty() {
            return stripped.to_string();
        }
    }
    trimmed.to_string()
}

fn norm_key(s: &str) -> String {
    s.trim().to_lowercase()
}

/// `item.playCount || 1`, depois `max(1, round(..))`, como no fallback TS.
fn target_reps(play_count: f64) -> f64 {
    let pc = if play_count == 0.0 || play_count.is_nan() { 1.0 } else { play_count };
    pc.round().max(1.0)
}

/// Monta os itens de uma playlist de jogo, criando as tarefas que faltam (match
/// case-insensitive pelo nome aparado). Tarefas novas usam categoria padrão; o
/// `fixupTaskCategories` do front recategoriza depois.
fn build_items(
    data: &mut AppData,
    task_ids: &mut HashMap<String, String>,
    game: &GamePlaylist,
) -> Vec<PlaylistItem> {
    let mut items = Vec::new();
    for entry in &game.scenario_list {
        let trimmed = entry.scenario_name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cleaned = clean_scenario_name(trimmed);
        let name = cleaned.trim();
        if name.is_empty() {
            continue;
        }
        let key = norm_key(name);
        let task_id = match task_ids.get(&key).cloned() {
            Some(id) => id,
            None => {
                let id = unique_id("task");
                data.tasks.push(Task {
                    id: id.clone(),
                    name: name.to_string(),
                    category: DEFAULT_CATEGORY.to_string(),
                    subcategory: DEFAULT_SUBCATEGORY.to_string(),
                    sessions: Vec::new(),
                    intent_cue: None,
                    source: None,
                    scenario_key: None,
                });
                task_ids.insert(key, id.clone());
                id
            }
        };
        items.push(PlaylistItem {
            id: unique_id("item"),
            task_id,
            target_mode: "reps".to_string(),
            target_value: target_reps(entry.play_count),
            ..Default::default()
        });
    }
    items
}

/// Atualiza uma playlist já existente com o mesmo nome (case-insensitive).
/// - `source` "user" (ou desconhecido): intocada, exceto a migração: se os taskIds
///   forem exatamente os da lista do jogo (mesma ordem), vira playlist de `origin`.
/// - playlist de jogo: só é reconstruída se a sequência de taskIds mudou; os alvos
///   (`targetMode`/`targetValue`) são preservados por `taskId`.
fn refresh_existing(pl: &mut Playlist, items: Vec<PlaylistItem>, origin: &str) {
    let is_game = pl.source == SOURCE_KOVAAK || pl.source == SOURCE_AIMLAB;
    let same_order = pl.items.len() == items.len()
        && pl.items.iter().zip(&items).all(|(old, new)| old.task_id == new.task_id);
    if !is_game {
        if !same_order {
            return;
        }
        pl.source = origin.to_string();
    }
    if same_order {
        return;
    }
    let rebuilt: Vec<PlaylistItem> = items
        .into_iter()
        .map(|mut item| {
            if let Some(old) = pl.items.iter().find(|o| o.task_id == item.task_id) {
                item.target_mode = old.target_mode.clone();
                item.target_value = old.target_value;
            }
            item
        })
        .collect();
    pl.items = rebuilt;
}

/// T2.5: sincroniza playlists dos jogos (KovaaK's em `kovaak`, Aim Lab em `aimlab`) com
/// `data.playlists`, numa única mutação. Regras:
/// - nova playlist de jogo -> criada com `source` "kovaak"/"aimlab";
/// - playlist com mesmo nome e `source` de usuário -> intocada (ou migrada, ver `refresh_existing`);
/// - playlist de jogo -> atualizada só se a lista de cenários mudou.
///
/// Tarefas faltantes são criadas. A tarefa ativa do usuário não muda, a não ser que não
/// haja nenhuma.
pub fn sync_game_playlists(
    data: &mut AppData,
    kovaak: &[GamePlaylist],
    aimlab: &[GamePlaylist],
) -> Result<SyncOutcome, String> {
    let total = kovaak.len() + aimlab.len();
    let tasks_before = data.tasks.len();

    let mut task_ids: HashMap<String, String> = HashMap::new();
    for task in &data.tasks {
        // Central (openVaim) tasks are identified by scenario_key, never by
        // display name: a same-named game playlist item must not attach here.
        if task.scenario_key.is_some() {
            continue;
        }
        task_ids.entry(norm_key(&task.name)).or_insert_with(|| task.id.clone());
    }
    let mut playlist_idx: HashMap<String, usize> = HashMap::new();
    for (i, pl) in data.playlists.iter().enumerate() {
        playlist_idx.insert(norm_key(&pl.name), i);
    }

    let mut imported = 0;
    let games = kovaak
        .iter()
        .map(|g| (SOURCE_KOVAAK, g))
        .chain(aimlab.iter().map(|g| (SOURCE_AIMLAB, g)));
    for (origin, game) in games {
        let name = game.playlist_name.trim();
        if name.is_empty() {
            continue;
        }
        let items = build_items(data, &mut task_ids, game);
        if items.is_empty() {
            continue;
        }
        let key = norm_key(name);
        match playlist_idx.get(&key).copied() {
            Some(idx) => refresh_existing(&mut data.playlists[idx], items, origin),
            None => {
                data.playlists.push(Playlist {
                    id: unique_id("pl"),
                    name: name.to_string(),
                    items,
                    created_at: chrono::Utc::now().to_rfc3339(),
                    auto_advance_mode: None,
                    source: origin.to_string(),
                    is_measurement: false,
                });
                playlist_idx.insert(key, data.playlists.len() - 1);
                imported += 1;
            }
        }
    }

    if data.tasks.len() > tasks_before && data.active_task_id.is_none() {
        data.active_task_id = data.tasks.first().map(|t| t.id.clone());
    }
    Ok(SyncOutcome { imported, total })
}

// ---------------------------------------------------------------------------
// Persister (debounce)
// ---------------------------------------------------------------------------

enum Msg {
    Dirty,
    Flush(mpsc::Sender<Result<(), String>>),
    Stop,
}

/// Thread que grava o snapshot depois de `debounce` de silêncio. O `writer` é injetado
/// (em produção: `storage::save_app_data`; em teste: um contador).
pub struct Persister {
    tx: Mutex<mpsc::Sender<Msg>>,
}

impl Persister {
    pub fn spawn<W>(core: Arc<DataCore>, debounce: Duration, writer: W) -> Persister
    where
        W: Fn(&AppData) -> Result<(), String> + Send + 'static,
    {
        let (tx, rx) = mpsc::channel::<Msg>();
        let spawned = thread::Builder::new()
            .name("data-persister".into())
            .spawn(move || {
                let write = || -> Result<(), String> {
                    // clona sob o lock de leitura e solta antes de ir ao disco
                    let (_, snapshot) = core.snapshot();
                    writer(&snapshot)
                };
                // Após falha de escrita espera mais antes de tentar de novo.
                let retry_wait = debounce.saturating_mul(5);
                let mut wait = debounce;
                let mut dirty = false;
                loop {
                    let msg = if dirty {
                        match rx.recv_timeout(wait) {
                            Ok(m) => Some(m),
                            Err(RecvTimeoutError::Timeout) => None,
                            Err(RecvTimeoutError::Disconnected) => Some(Msg::Stop),
                        }
                    } else {
                        match rx.recv() {
                            Ok(m) => Some(m),
                            Err(_) => return,
                        }
                    };
                    match msg {
                        Some(Msg::Dirty) => {
                            dirty = true;
                            wait = debounce;
                        }
                        Some(Msg::Flush(ack)) => {
                            let result = if dirty { write() } else { Ok(()) };
                            if result.is_ok() {
                                dirty = false;
                            }
                            let _ = ack.send(result);
                        }
                        Some(Msg::Stop) => {
                            if dirty {
                                let _ = write();
                            }
                            return;
                        }
                        None => match write() {
                            Ok(()) => dirty = false,
                            Err(e) => {
                                eprintln!("[data_store] falha ao gravar app_data: {e}");
                                wait = retry_wait;
                            }
                        },
                    }
                }
            });
        if let Err(e) = spawned {
            eprintln!("[data_store] falha ao iniciar o persister: {e}");
        }
        Persister { tx: Mutex::new(tx) }
    }

    /// Sinaliza que há dados novos (reinicia o debounce).
    pub fn mark_dirty(&self) {
        let _ = self.tx.lock().unwrap_or_else(|e| e.into_inner()).send(Msg::Dirty);
    }

    /// Grava agora (se houver mudança pendente) e espera terminar.
    /// `Err` se a gravação falhou ou se a thread não existe mais.
    pub fn flush(&self) -> Result<(), String> {
        let (ack_tx, ack_rx) = mpsc::channel();
        self.tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(Msg::Flush(ack_tx))
            .map_err(|_| "persister_stopped".to_string())?;
        ack_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "persister_timeout".to_string())?
    }
}

impl Drop for Persister {
    fn drop(&mut self) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(Msg::Stop);
        }
    }
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn core_with_task() -> (DataCore, String) {
        let core = DataCore::new(AppData::default());
        let (id, _, _) = core
            .mutate(|d| create_task(d, "1w2ts Pasu", "Click Timing", "Precision"))
            .unwrap();
        (core, id)
    }

    fn run(scenario: &str, source: &str) -> KovaakRun {
        KovaakRun {
            scenario: scenario.into(),
            score: 100.0,
            sens: 40.0,
            fov: 103.0,
            datetime: "2026-10-12T14:30:22".into(),
            source_file: source.into(),
            ..Default::default()
        }
    }

    #[test]
    fn concurrent_manual_sessions_are_exact() {
        let (core, task_id) = core_with_task();
        let base_rev = core.revision();
        thread::scope(|s| {
            for t in 0..8 {
                let core = &core;
                let task_id = task_id.clone();
                s.spawn(move || {
                    for i in 0..125 {
                        let score = 100.0 + (t * 125 + i) as f64;
                        core.mutate(|d| add_manual_sessions(d, &task_id, "2026-10-12", 40.0, &[score]))
                            .unwrap();
                    }
                });
            }
        });
        let (rev, data) = core.snapshot();
        assert_eq!(data.tasks[0].sessions.len(), 1000);
        assert_eq!(rev - base_rev, 1000);
        assert_eq!(rev, 1001); // 1 create_task + 1000 sessões
        let ids: std::collections::HashSet<_> =
            data.tasks[0].sessions.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids.len(), 1000);
    }

    #[test]
    fn revision_is_exactly_1000_for_1000_mutations_from_zero() {
        let core = DataCore::new(AppData::default());
        thread::scope(|s| {
            for _ in 0..8 {
                let core = &core;
                s.spawn(move || {
                    for _ in 0..125 {
                        core.mutate(|d| create_task(d, "t", "", "")).unwrap();
                    }
                });
            }
        });
        assert_eq!(core.revision(), 1000);
        assert_eq!(core.snapshot().1.tasks.len(), 1000);
    }

    #[test]
    fn failed_mutation_does_not_bump_revision() {
        let (core, _) = core_with_task();
        let rev = core.revision();
        let err = core.mutate(|d| create_task(d, "   ", "a", "b")).unwrap_err();
        assert_eq!(err, "empty_name");
        assert_eq!(core.revision(), rev);
    }

    #[test]
    fn error_codes_for_missing_ids() {
        let (core, task_id) = core_with_task();
        let e = |r: Result<(), String>| r.unwrap_err();
        let mut data = core.snapshot().1;
        assert_eq!(e(update_task_meta(&mut data, "nope", Some("x"), None, None, None)), "task_not_found");
        assert_eq!(e(update_task_meta(&mut data, &task_id, Some(" "), None, None, None)), "empty_name");
        assert_eq!(e(delete_task(&mut data, "nope")), "task_not_found");
        assert_eq!(e(set_active_task(&mut data, Some("nope"))), "task_not_found");
        assert_eq!(e(delete_session(&mut data, "nope", "s")), "task_not_found");
        assert_eq!(e(delete_session(&mut data, &task_id, "nope")), "session_not_found");
        assert_eq!(e(delete_playlist(&mut data, "nope")), "playlist_not_found");
        assert_eq!(
            add_manual_sessions(&mut data, "nope", "2026-10-12", 40.0, &[1.0]).unwrap_err(),
            "task_not_found"
        );
        assert_eq!(
            add_manual_sessions(&mut data, &task_id, "2026-10-12", 40.0, &[]).unwrap_err(),
            "invalid_payload"
        );
        let pl = Playlist { name: " ".into(), ..Playlist::default() };
        assert_eq!(upsert_playlist(&mut data, pl).unwrap_err(), "empty_name");
        // nada foi alterado pelos erros
        assert!(data.tasks[0].sessions.is_empty());
    }

    #[test]
    fn update_and_delete_task_flow() {
        let mut data = AppData::default();
        let a = create_task(&mut data, " A ", "", "").unwrap();
        let b = create_task(&mut data, "B", "Cat", "Sub").unwrap();
        assert_eq!(data.tasks[0].name, "A");
        assert_eq!(data.tasks[0].category, DEFAULT_CATEGORY);
        assert_eq!(data.active_task_id.as_deref(), Some(b.as_str()));
        update_task_meta(&mut data, &a, Some("A2"), Some("C2"), None, None).unwrap();
        assert_eq!(data.tasks[0].name, "A2");
        assert_eq!(data.tasks[0].category, "C2");
        assert_eq!(data.tasks[0].subcategory, DEFAULT_SUBCATEGORY);
        delete_task(&mut data, &b).unwrap();
        assert_eq!(data.active_task_id.as_deref(), Some(a.as_str()));
        delete_task(&mut data, &a).unwrap();
        assert_eq!(data.active_task_id, None);
    }

    #[test]
    fn set_session_focus_sets_and_clears() {
        let (core, task_id) = core_with_task();
        let (ids, _, _) = core
            .mutate(|d| add_manual_sessions(d, &task_id, "2026-10-12", 40.0, &[100.0]))
            .unwrap();
        let sid = ids[0].clone();
        let mut data = core.snapshot().1;
        set_session_focus(&mut data, &task_id, &sid, Some("on")).unwrap();
        assert_eq!(data.tasks[0].sessions[0].focus.as_deref(), Some("on"));
        set_session_focus(&mut data, &task_id, &sid, Some("auto")).unwrap();
        assert_eq!(data.tasks[0].sessions[0].focus.as_deref(), Some("auto"));
        set_session_focus(&mut data, &task_id, &sid, None).unwrap();
        assert_eq!(data.tasks[0].sessions[0].focus, None);
        assert_eq!(
            set_session_focus(&mut data, &task_id, &sid, Some("bogus")).unwrap_err(),
            "invalid_payload"
        );
        assert_eq!(set_session_focus(&mut data, "nope", &sid, None).unwrap_err(), "task_not_found");
        assert_eq!(
            set_session_focus(&mut data, &task_id, "nope", None).unwrap_err(),
            "session_not_found"
        );
    }

    #[test]
    fn intent_cue_is_trimmed_truncated_and_clearable() {
        let mut data = AppData::default();
        let id = create_task(&mut data, "A", "", "").unwrap();
        let long = "x".repeat(200);
        update_task_meta(&mut data, &id, None, None, None, Some(&long)).unwrap();
        assert_eq!(data.tasks[0].intent_cue.as_ref().unwrap().chars().count(), 80);
        update_task_meta(&mut data, &id, None, None, None, Some("  foco no pulso  ")).unwrap();
        assert_eq!(data.tasks[0].intent_cue.as_deref(), Some("foco no pulso"));
        update_task_meta(&mut data, &id, None, None, None, None).unwrap();
        assert_eq!(data.tasks[0].intent_cue.as_deref(), Some("foco no pulso"));
        update_task_meta(&mut data, &id, None, None, None, Some("  ")).unwrap();
        assert_eq!(data.tasks[0].intent_cue, None);
    }

    #[test]
    fn playlist_upsert_generates_ids_and_replaces() {
        let mut data = AppData::default();
        let mut pl = Playlist { name: "Warmup".into(), ..Playlist::default() };
        pl.items.push(crate::model::PlaylistItem {
            task_id: "t".into(),
            target_mode: "reps".into(),
            target_value: 3.0,
            ..Default::default()
        });
        let id = upsert_playlist(&mut data, pl).unwrap();
        assert!(id.starts_with("pl_"));
        assert!(!data.playlists[0].items[0].id.is_empty());
        assert!(!data.playlists[0].created_at.is_empty());
        assert_eq!(data.playlists[0].source, "user");
        let mut edited = data.playlists[0].clone();
        edited.name = "Warmup 2".into();
        upsert_playlist(&mut data, edited).unwrap();
        assert_eq!(data.playlists.len(), 1);
        assert_eq!(data.playlists[0].name, "Warmup 2");
        delete_playlist(&mut data, &id).unwrap();
        assert!(data.playlists.is_empty());
    }

    #[test]
    fn add_run_dedupes_by_source_file() {
        let core = DataCore::new(AppData::default());
        let first = core
            .mutate_opt(|d| Ok(add_run(d, &run("Scen A", "a.csv"))))
            .unwrap()
            .expect("first run recorded");
        assert!(first.0.is_new_task);
        assert_eq!(first.1, 1);
        let dup = core
            .mutate_opt(|d| Ok(add_run(d, &run("Scen A", "a.csv"))))
            .unwrap();
        assert!(dup.is_none());
        assert_eq!(core.revision(), 1, "duplicata não bumpa a revisão");
        let second = core
            .mutate_opt(|d| Ok(add_run(d, &run("scen a", "b.csv"))))
            .unwrap()
            .unwrap();
        assert!(!second.0.is_new_task);
        assert_eq!(second.0.task_id, first.0.task_id);
        let data = core.snapshot().1;
        assert_eq!(data.tasks.len(), 1);
        assert_eq!(data.tasks[0].sessions.len(), 2);
        assert_eq!(data.tasks[0].sessions[0].date, "2026-10-12");
        assert_eq!(data.active_task_id.as_deref(), Some(first.0.task_id.as_str()));
    }

    #[test]
    fn add_run_recognises_legacy_alias_key() {
        // Existing run stored under the OLD Aim Lab key; the same play now
        // arrives with a playId key plus the old key as alias: no duplicate.
        let mut data = AppData::default();
        let old = run("VT Pasu", "AimLab_VT_Pasu_100_2026-10-12_14:30:22");
        assert!(add_run(&mut data, &old).is_some());

        let mut incoming = run("VT Pasu", "AimLab_play_play-1");
        incoming.source_file_aliases = vec!["AimLab_VT_Pasu_100_2026-10-12_14:30:22".to_string()];
        assert!(add_run(&mut data, &incoming).is_none(), "alias must dedupe, not duplicate");
        assert_eq!(data.tasks[0].sessions.len(), 1);
    }

    #[test]
    fn batch_recognises_legacy_alias_and_csv_content_keys() {
        let mut data = AppData::default();
        // Stored under OLD keys: Aim Lab legacy play key and Aim Lab CSV index key.
        let legacy_play = run("VT Pasu", "AimLab_VT_Pasu_100_2026-10-12_14:30:22");
        let legacy_csv = run("Sixshot", "CSV_export.csv_7");
        add_runs_batch(&mut data, &[legacy_play, legacy_csv], |_, _| false);
        assert_eq!(data.tasks.len(), 2);

        // Same plays with new keys: playId key + legacy alias; CSV content key
        // (different row index now, so the index alias misses, content hits).
        let mut by_play = run("VT Pasu", "AimLab_play_play-1");
        by_play.source_file_aliases = vec!["AimLab_VT_Pasu_100_2026-10-12_14:30:22".to_string()];
        let mut by_csv = run("Sixshot", "AimLabCSV_deadbeef01234567");
        by_csv.source_file_aliases = vec!["CSV_export.csv_3".to_string()];
        by_csv.dedupe_by_content = true;
        let out = add_runs_batch(&mut data, &[by_play, by_csv], |_, _| false);
        assert_eq!(out, BatchOutcome { new: 0, skipped: 2 }, "old imports must not duplicate");
        let total: usize = data.tasks.iter().map(|t| t.sessions.len()).sum();
        assert_eq!(total, 2);
    }

    #[test]
    fn batch_date_only_dedupe_for_legacy_session_without_datetime_consumes_once() {
        // Bug2a reproduction: stored legacy session has datetime None and only
        // date="2026-10-12"; incoming runs have full timestamps, same
        // scenario/score/sens. First must dedupe, second (genuinely different
        // run, same day) must NOT be collapsed beyond the one stored session.
        let mut data = AppData::default();
        data.tasks.push(Task {
            id: "legacy".into(),
            name: "VT Pasu".into(),
            sessions: vec![Session {
                id: "s-legacy".into(),
                date: "2026-10-12".into(),
                sens: 40.0,
                pb: 100.0,
                threshold: 0.0,
                source_file: Some("AimLab_VT_Pasu_100_2026-10-12_14:30:22".into()),
                datetime: None,
                ..Default::default()
            }],
            ..Default::default()
        });
        let mut first = run("VT Pasu", "AimLab_play_play-1");
        first.dedupe_by_content = true;
        let mut second = run("VT Pasu", "AimLab_play_play-2");
        second.dedupe_by_content = true;
        // Single incoming run first: must match the legacy stored session by
        // date-only (same day/score/sens), not be added as new.
        let mut solo_data = data.clone();
        let solo = add_runs_batch(&mut solo_data, &[first.clone()], |_, _| false);
        assert_eq!(solo, BatchOutcome { new: 0, skipped: 1 }, "legacy date-only session must dedupe the full-timestamp incoming run");
        assert_eq!(solo_data.tasks[0].sessions.len(), 1);
        let out = add_runs_batch(&mut data, &[first, second], |_, _| false);
        assert_eq!(out, BatchOutcome { new: 1, skipped: 1 }, "one stored legacy session consumes exactly one incoming run");
        assert_eq!(data.tasks[0].sessions.len(), 2);
    }

    #[test]
    fn batch_date_only_dedupe_requires_same_day_scenario_score_and_sens() {
        let mut data = AppData::default();
        data.tasks.push(Task {
            id: "legacy".into(),
            name: "VT Pasu".into(),
            sessions: vec![Session {
                id: "s-legacy".into(),
                date: "2026-10-12".into(),
                sens: 40.0,
                pb: 100.0,
                threshold: 0.0,
                source_file: Some("AimLab_VT_Pasu_100_2026-10-12_14:30:22".into()),
                datetime: None,
                ..Default::default()
            }],
            ..Default::default()
        });
        let mut diff_day = run("VT Pasu", "AimLab_play_other-day");
        diff_day.datetime = "2026-10-13T14:30:22".into();
        diff_day.dedupe_by_content = true;
        let mut diff_sens = run("VT Pasu", "AimLab_play_other-sens");
        diff_sens.sens = 41.0;
        diff_sens.dedupe_by_content = true;
        let out = add_runs_batch(&mut data, &[diff_day, diff_sens], |_, _| false);
        assert_eq!(out, BatchOutcome { new: 2, skipped: 0 });
    }

    #[test]
    fn sync_game_playlists_excludes_central_tasks_from_name_index() {
        // Bug4 reproduction: a KovaaK playlist item named like an openVaim
        // (scenario_key) task must create/attach a legacy task, not the keyed one.
        let mut data = AppData::default();
        data.tasks.push(Task {
            id: "central-task".into(),
            name: "Shared Name".into(),
            source: Some("openvaim".into()),
            scenario_key: Some("strafe-shared".into()),
            ..Default::default()
        });
        let out = sync_game_playlists(&mut data, &[game("Routine", &[("Shared Name", 1.0)])], &[]).unwrap();
        assert_eq!(out, SyncOutcome { imported: 1, total: 1 });
        assert_eq!(data.tasks.len(), 2, "keyed task must not be reused by name");
        let item_task_id = data.playlists[0].items[0].task_id.clone();
        assert_ne!(item_task_id, "central-task");
        let attached = data.tasks.iter().find(|t| t.id == item_task_id).unwrap();
        assert_eq!(attached.scenario_key, None);
    }

    fn central_run(scenario: &str, key: &str, trainer: &str, run_id: &str) -> KovaakRun {
        KovaakRun {
            scenario: scenario.into(),
            score: 812.5,
            sens: 38.2,
            fov: 0.0,
            datetime: "2026-12-13T18:00:00Z".into(),
            source_file: format!("CentralAimRun_{run_id}"),
            game: trainer.into(),
            scenario_key: Some(key.into()),
            completed: Some(true),
            ..Default::default()
        }
    }

    #[test]
    fn central_run_instants_are_stored_as_local_wall_time() {
        use chrono::TimeZone;
        let mut data = AppData::default();
        let mut run = central_run("A-D reversal, 1 tap", "strafe-ad-reversal", "openvaim", "id-tz");
        run.datetime = "2026-12-13T01:30:00.500Z".into();
        add_run(&mut data, &run).expect("recorded");
        let expected = chrono::Utc
            .with_ymd_and_hms(2026, 12, 13, 1, 30, 0)
            .unwrap()
            .with_timezone(&chrono::Local)
            .format("%Y-%m-%dT%H:%M:%S")
            .to_string();
        let session = &data.tasks[0].sessions[0];
        assert_eq!(session.datetime.as_deref(), Some(expected.as_str()));
        assert_eq!(session.date, expected[..10]);

        // With a duration, the stored time is the end of the round.
        run.stats.fight_time = Some(60.0);
        let end = chrono::Utc
            .with_ymd_and_hms(2026, 12, 13, 1, 31, 0)
            .unwrap()
            .with_timezone(&chrono::Local)
            .format("%Y-%m-%dT%H:%M:%S")
            .to_string();
        assert_eq!(session_wall_time(&run), end);

        // Other trainers already write local time: stored as is.
        let mut other = central_run("KovaaK", "x", "kovaak", "id-k");
        other.scenario_key = None;
        other.datetime = "2026-12-13T01:30:00".into();
        assert_eq!(session_wall_time(&other), "2026-12-13T01:30:00");
    }

    #[test]
    fn central_runs_match_by_trainer_and_scenario_key_never_by_name() {
        let mut data = AppData::default();
        // Legacy KovaaK task with the same display name.
        let legacy = run("A-D reversal, 1 tap", "kovaak.csv");
        assert!(add_run(&mut data, &legacy).is_some());

        // Central run with the same display name must NOT merge into it.
        let c1 = central_run("A-D reversal, 1 tap", "strafe-ad-reversal", "openvaim", "id-1");
        let out1 = add_run(&mut data, &c1).expect("central run recorded");
        assert!(out1.is_new_task, "same name, different identity -> new task");
        assert_eq!(data.tasks.len(), 2);
        let central_task = data.tasks.iter().find(|t| t.scenario_key.as_deref() == Some("strafe-ad-reversal")).unwrap();
        assert_eq!(central_task.source.as_deref(), Some("openvaim"));

        // Same identity, renamed display name: same task.
        let c2 = central_run("Renamed display", "strafe-ad-reversal", "openvaim", "id-2");
        let out2 = add_run(&mut data, &c2).expect("second central run recorded");
        assert_eq!(out2.task_id, out1.task_id);
        assert!(!out2.is_new_task);

        // Same key but different trainer: separate task.
        let c3 = central_run("A-D reversal, 1 tap", "strafe-ad-reversal", "othertrainer", "id-3");
        let out3 = add_run(&mut data, &c3).expect("third central run recorded");
        assert!(out3.is_new_task);
        assert_eq!(data.tasks.len(), 3);

        // Dedupe by runId (source_file): replaying id-1 is a no-op.
        assert!(add_run(&mut data, &c1).is_none());
        let total: usize = data.tasks.iter().map(|t| t.sessions.len()).sum();
        assert_eq!(total, 4);
    }

    #[test]
    fn central_batch_keeps_identities_separate_and_dedupes_run_id() {
        let mut data = AppData::default();
        let batch = vec![
            central_run("Same Name", "key-a", "openvaim", "b-1"),
            central_run("Same Name", "key-a", "openvaim", "b-2"),
            central_run("Same Name", "key-b", "openvaim", "b-3"),
            central_run("Same Name", "key-a", "openvaim", "b-1"), // duplicate runId in batch
            run("Same Name", "legacy.csv"),                        // legacy name match must not hit keyed tasks
        ];
        let out = add_runs_batch(&mut data, &batch, |_, _| false);
        assert_eq!(out, BatchOutcome { new: 4, skipped: 1 });
        assert_eq!(data.tasks.len(), 3);
        let keyed_a = data.tasks.iter().find(|t| t.scenario_key.as_deref() == Some("key-a")).unwrap();
        assert_eq!(keyed_a.sessions.len(), 2);
        let legacy = data.tasks.iter().find(|t| t.scenario_key.is_none()).unwrap();
        assert_eq!(legacy.sessions.len(), 1);
    }

    #[test]
    fn concurrent_add_run_same_file_records_once() {
        let core = DataCore::new(AppData::default());
        let recorded = AtomicUsize::new(0);
        thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    if core.mutate_opt(|d| Ok(add_run(d, &run("S", "same.csv")))).unwrap().is_some() {
                        recorded.fetch_add(1, Ordering::SeqCst);
                    }
                });
            }
        });
        assert_eq!(recorded.load(Ordering::SeqCst), 1);
        assert_eq!(core.snapshot().1.tasks[0].sessions.len(), 1);
    }

    #[test]
    fn add_runs_batch_5k_existing_plus_5k_new() {
        let mut data = AppData::default();
        let existing: Vec<KovaakRun> = (0..5000)
            .map(|i| run(&format!("Scen {}", i % 50), &format!("old{i}.csv")))
            .collect();
        let first = add_runs_batch(&mut data, &existing, |_, _| false);
        assert_eq!(first, BatchOutcome { new: 5000, skipped: 0 });
        assert_eq!(data.tasks.len(), 50);

        let mut all = existing.clone();
        all.extend((0..5000).map(|i| run(&format!("scen {}", i % 60), &format!("new{i}.csv"))));
        let started = std::time::Instant::now();
        let out = add_runs_batch(&mut data, &all, |_, _| false);
        assert_eq!(out, BatchOutcome { new: 5000, skipped: 5000 });
        assert!(started.elapsed() < Duration::from_secs(5));
        let total: usize = data.tasks.iter().map(|t| t.sessions.len()).sum();
        assert_eq!(total, 10_000);
        assert_eq!(data.tasks.len(), 60, "nomes casam sem diferenciar maiúsculas");
        let sources: std::collections::HashSet<_> = data
            .tasks
            .iter()
            .flat_map(|t| t.sessions.iter().filter_map(|s| s.source_file.clone()))
            .collect();
        assert_eq!(sources.len(), 10_000);
    }

    #[test]
    fn add_runs_batch_dedupes_inside_batch_and_fixes_existing() {
        let mut data = AppData::default();
        let mut stale = run("A", "x.csv");
        stale.sens = 0.5;
        add_runs_batch(&mut data, &[stale], |_, _| false);
        let mut fixed = run("A", "x.csv");
        fixed.sens = 50.0;
        let batch = vec![fixed, run("B", "y.csv"), run("B", "y.csv")];
        let out = add_runs_batch(&mut data, &batch, |s, r| {
            if s.sens > 0.0 && s.sens < 2.5 && r.sens >= 2.5 {
                s.sens = r.sens;
                true
            } else {
                false
            }
        });
        assert_eq!(out, BatchOutcome { new: 2, skipped: 1 });
        assert_eq!(data.tasks[0].sessions[0].sens, 50.0);
        assert_eq!(data.tasks[1].sessions.len(), 1);
    }

    #[test]
    fn replace_all_bumps_revision_and_fixes_state() {
        let (core, _) = core_with_task();
        let rev = core.revision();
        let mut incoming = AppData { active_task_id: Some("ghost".into()), ..AppData::default() };
        incoming.tasks.push(Task { id: "t1".into(), name: "N".into(), ..Task::default() });
        incoming.tasks.push(Task { id: "t1".into(), name: "M".into(), ..Task::default() });
        let (_, new_rev, snap) = core.mutate(|d| { replace_all(d, incoming); Ok(()) }).unwrap();
        assert_eq!(new_rev, rev + 1);
        assert_eq!(snap.tasks.len(), 2);
        assert_ne!(snap.tasks[0].id, snap.tasks[1].id);
        assert_eq!(snap.active_task_id.as_deref(), Some(snap.tasks[0].id.as_str()));
    }

    fn game(name: &str, scenarios: &[(&str, f64)]) -> GamePlaylist {
        GamePlaylist {
            playlist_name: name.into(),
            playlist_id: None,
            scenario_list: scenarios
                .iter()
                .map(|(s, c)| crate::model::GamePlaylistItem {
                    scenario_name: (*s).into(),
                    play_count: *c,
                })
                .collect(),
            description: None,
        }
    }

    fn task_id_of(data: &AppData, name: &str) -> String {
        data.tasks.iter().find(|t| t.name == name).expect("task exists").id.clone()
    }

    fn item(id: &str, task_id: &str, mode: &str, value: f64) -> PlaylistItem {
        PlaylistItem {
            id: id.into(),
            task_id: task_id.into(),
            target_mode: mode.into(),
            target_value: value,
            ..Default::default()
        }
    }

    #[test]
    fn user_playlist_with_same_name_is_untouched() {
        let mut data = AppData::default();
        data.tasks.push(Task { id: "t1".into(), name: "Scen A".into(), ..Task::default() });
        data.playlists.push(Playlist {
            id: "pl_user".into(),
            name: "Warmup".into(),
            items: vec![item("i1", "t1", "time", 90.0)],
            created_at: "2026-01-01".into(),
            auto_advance_mode: None,
            source: "user".into(),
            ..Default::default()
        });
        let before = serde_json::to_string(&data.playlists).unwrap();

        let out = sync_game_playlists(
            &mut data,
            &[game(" warmup ", &[("Scen A", 3.0), ("Scen B", 2.0)])],
            &[],
        )
        .unwrap();

        assert_eq!(out, SyncOutcome { imported: 0, total: 1 });
        assert_eq!(serde_json::to_string(&data.playlists).unwrap(), before);
    }

    #[test]
    fn reordered_game_playlist_keeps_targets_by_task_id() {
        let mut data = AppData::default();
        let first = sync_game_playlists(&mut data, &[game("Routine", &[("A", 1.0), ("B", 1.0)])], &[])
            .unwrap();
        assert_eq!(first, SyncOutcome { imported: 1, total: 1 });
        let (a, b) = (task_id_of(&data, "A"), task_id_of(&data, "B"));
        {
            let items = &mut data.playlists[0].items;
            items[0].target_mode = "time".into();
            items[0].target_value = 90.0;
            items[1].target_value = 7.0;
        }

        let out = sync_game_playlists(
            &mut data,
            &[game("Routine", &[("B", 1.0), ("C", 4.0), ("A", 1.0)])],
            &[],
        )
        .unwrap();

        assert_eq!(out, SyncOutcome { imported: 0, total: 1 });
        let c = task_id_of(&data, "C");
        let pl = &data.playlists[0];
        assert_eq!(pl.source, "kovaak");
        let got: Vec<(&str, &str, f64)> = pl
            .items
            .iter()
            .map(|i| (i.task_id.as_str(), i.target_mode.as_str(), i.target_value))
            .collect();
        assert_eq!(
            got,
            vec![
                (b.as_str(), "reps", 7.0),
                (c.as_str(), "reps", 4.0),
                (a.as_str(), "time", 90.0),
            ]
        );
    }

    #[test]
    fn unchanged_game_playlist_is_not_rebuilt() {
        let mut data = AppData::default();
        sync_game_playlists(&mut data, &[game("Routine", &[("A", 1.0), ("B", 2.0)])], &[]).unwrap();
        data.playlists[0].items[0].target_value = 90.0;
        let before = serde_json::to_string(&data.playlists).unwrap();

        // mesmo conteúdo, com caixa diferente no nome do cenário: mesma tarefa, nada muda
        let out = sync_game_playlists(&mut data, &[game("Routine", &[("a", 1.0), ("B", 2.0)])], &[])
            .unwrap();

        assert_eq!(out, SyncOutcome { imported: 0, total: 1 });
        assert_eq!(serde_json::to_string(&data.playlists).unwrap(), before, "ids e alvos intactos");
        assert_eq!(data.tasks.len(), 2);
    }

    #[test]
    fn new_playlists_get_their_game_source_and_clean_names() {
        let mut data = AppData::default();
        let out = sync_game_playlists(
            &mut data,
            &[game("Kovaak Pack", &[("CsLevel.Lowgravity56.VT Suave.RX1H0T", 2.0)])],
            &[game("Aim Lab Path", &[("Pasu Small", 0.0)])],
        )
        .unwrap();

        assert_eq!(out, SyncOutcome { imported: 2, total: 2 });
        let kovaak = data.playlists.iter().find(|p| p.name == "Kovaak Pack").unwrap();
        assert_eq!(kovaak.source, "kovaak");
        assert_eq!(kovaak.items[0].target_value, 2.0);
        assert_eq!(kovaak.items[0].target_mode, "reps");
        assert_eq!(kovaak.items[0].task_id, task_id_of(&data, "VT Suave"));
        let aimlab = data.playlists.iter().find(|p| p.name == "Aim Lab Path").unwrap();
        assert_eq!(aimlab.source, "aimlab");
        assert_eq!(aimlab.items[0].target_value, 1.0, "0 vira 1");
        assert!(data.playlists.iter().all(|p| !p.id.is_empty() && !p.created_at.is_empty()));
        assert_eq!(data.tasks.len(), 2);
        assert!(data.tasks.iter().all(|t| t.category == DEFAULT_CATEGORY && t.subcategory == DEFAULT_SUBCATEGORY));
    }

    #[test]
    fn legacy_user_playlist_with_identical_tasks_is_migrated() {
        let mut data = AppData::default();
        data.tasks.push(Task { id: "tA".into(), name: "A".into(), ..Task::default() });
        data.tasks.push(Task { id: "tB".into(), name: "B".into(), ..Task::default() });
        data.playlists.push(Playlist {
            id: "pl_old".into(),
            name: "Routine".into(),
            items: vec![item("i1", "tA", "time", 60.0), item("i2", "tB", "reps", 3.0)],
            created_at: "2026-01-01".into(),
            auto_advance_mode: None,
            source: "user".into(),
            ..Default::default()
        });

        let out = sync_game_playlists(&mut data, &[game("routine", &[("A", 1.0), ("B", 1.0)])], &[])
            .unwrap();

        assert_eq!(out, SyncOutcome { imported: 0, total: 1 });
        let pl = &data.playlists[0];
        assert_eq!(pl.id, "pl_old");
        assert_eq!(pl.source, "kovaak");
        assert_eq!(pl.items.len(), 2);
        assert_eq!((pl.items[0].target_mode.as_str(), pl.items[0].target_value), ("time", 60.0));
        assert_eq!((pl.items[1].target_mode.as_str(), pl.items[1].target_value), ("reps", 3.0));
    }

    #[test]
    fn clean_name_and_target_rules_match_the_ts_fallback() {
        assert_eq!(clean_scenario_name("CsLevel.Lowgravity56.VT Suave.RX1H0T"), "VT Suave");
        assert_eq!(clean_scenario_name("CsLevel.VT Float.QZWM5U"), "VT Float");
        assert_eq!(clean_scenario_name("CsLevel-abc123"), "abc123");
        assert_eq!(clean_scenario_name("CsLevel"), "CsLevel");
        assert_eq!(clean_scenario_name("  Plain  "), "Plain");
        assert_eq!(target_reps(2.5), 3.0);
        assert_eq!(target_reps(0.2), 1.0);
        assert_eq!(target_reps(0.0), 1.0);
    }

    fn counting_persister(debounce_ms: u64) -> (Arc<DataCore>, Persister, Arc<AtomicUsize>, Arc<Mutex<usize>>) {
        let core = Arc::new(DataCore::new(AppData::default()));
        let writes = Arc::new(AtomicUsize::new(0));
        let last_tasks = Arc::new(Mutex::new(0usize));
        let (w, lt) = (writes.clone(), last_tasks.clone());
        let persister = Persister::spawn(core.clone(), Duration::from_millis(debounce_ms), move |d| {
            w.fetch_add(1, Ordering::SeqCst);
            *lt.lock().unwrap() = d.tasks.len();
            Ok(())
        });
        (core, persister, writes, last_tasks)
    }

    #[test]
    fn persister_writes_once_per_burst() {
        let (core, persister, writes, last) = counting_persister(150);
        for _ in 0..100 {
            core.mutate(|d| create_task(d, "t", "", "")).unwrap();
            persister.mark_dirty();
        }
        assert_eq!(writes.load(Ordering::SeqCst), 0, "ainda dentro do debounce");
        thread::sleep(Duration::from_millis(600));
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        assert_eq!(*last.lock().unwrap(), 100);

        // segunda rajada => segunda escrita
        core.mutate(|d| create_task(d, "t", "", "")).unwrap();
        persister.mark_dirty();
        thread::sleep(Duration::from_millis(600));
        assert_eq!(writes.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn persister_flush_writes_immediately_and_only_when_dirty() {
        let (core, persister, writes, last) = counting_persister(5_000);
        persister.flush().unwrap();
        assert_eq!(writes.load(Ordering::SeqCst), 0, "sem mudança, sem escrita");
        core.mutate(|d| create_task(d, "t", "", "")).unwrap();
        persister.mark_dirty();
        persister.flush().unwrap();
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        assert_eq!(*last.lock().unwrap(), 1);
        persister.flush().unwrap();
        assert_eq!(writes.load(Ordering::SeqCst), 1, "flush repetido não regrava");
    }

    #[test]
    fn persister_flush_reports_writer_error_and_retries() {
        let core = Arc::new(DataCore::new(AppData::default()));
        let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let f = fail.clone();
        let persister = Persister::spawn(core.clone(), Duration::from_millis(5_000), move |_| {
            if f.load(Ordering::SeqCst) { Err("disk".into()) } else { Ok(()) }
        });
        core.mutate(|d| create_task(d, "t", "", "")).unwrap();
        persister.mark_dirty();
        assert_eq!(persister.flush().unwrap_err(), "disk");
        fail.store(false, Ordering::SeqCst);
        persister.flush().unwrap();
    }
}
