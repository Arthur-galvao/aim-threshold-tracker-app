//! Match reader: measures every player in a downloaded replay against the
//! rest of the lobby. Pure streaming analysis over `vrfkit`; the definitions
//! mirror the reference implementation exactly (see contrato-partidas.md).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use vrfkit::{FieldRecord, ReplayEvent, ReplayReader};

pub const UNSUPPORTED_MODE: &str = "unsupported_mode";
const READ_FAILED: &str = "read_failed";

const GAP_MS: i64 = 500;
const LAG_MS: i64 = 72;
const MAX_DEG: f64 = 12.0;
const REAL_FIGHT_MS: i64 = 1500;
const AIM_Z: f64 = 60.0;
const HIT_TOL_MS: i64 = 40;
const DEADZONE: f64 = 0.275;
// .NET ticks between 0001-01-01 and the Unix epoch, in 100 ns units.
const TICKS_AT_UNIX_EPOCH: i64 = 621_355_968_000_000_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSummary {
    pub id: String,
    pub played_at_ms: i64,
    pub map: String,
    pub build: String,
    pub rounds: u32,
    pub players: Vec<MatchPlayer>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchPlayer {
    pub subject: String,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Rifle,
    Sniper,
    Smg,
    Shotgun,
    Heavy,
    Pistol,
    Other,
}

impl Kind {
    fn run_speed(self) -> f64 {
        match self {
            Kind::Rifle | Kind::Shotgun => 540.0,
            Kind::Sniper | Kind::Heavy => 513.0,
            Kind::Smg | Kind::Pistol | Kind::Other => 573.75,
        }
    }

    fn excluded(self) -> bool {
        matches!(self, Kind::Sniper | Kind::Shotgun)
    }
}

fn weapon_kind(path: &str) -> Option<Kind> {
    if !path.contains("/Guns/") && !path.contains("Gun_") {
        return None;
    }
    if path.contains("AssaultRifle") || path.contains("Rifles") {
        Some(Kind::Rifle)
    } else if path.contains("Sniper") {
        Some(Kind::Sniper)
    } else if path.contains("SubMachine") {
        Some(Kind::Smg)
    } else if path.contains("Shotgun") {
        Some(Kind::Shotgun)
    } else if path.contains("HvyMachine") {
        Some(Kind::Heavy)
    } else if path.contains("Sidearm") || path.contains("Pistol") {
        Some(Kind::Pistol)
    } else {
        Some(Kind::Other)
    }
}

fn wrap_deg(a: f64) -> f64 {
    (a + 180.0).rem_euclid(360.0) - 180.0
}

fn ticks_to_ms(ticks: i64) -> i64 {
    (ticks - TICKS_AT_UNIX_EPOCH) / 10_000
}

pub fn map_name(level_name: &str) -> String {
    let segment = level_name.rsplit('/').next().unwrap_or(level_name);
    let name = match segment {
        "Ascent" => "Ascent",
        "Bonsai" => "Split",
        "Canyon" => "Fracture",
        "Duality" => "Bind",
        "Foxtrot" => "Breeze",
        "Infinity" => "Abyss",
        "Jam" => "Lotus",
        "Juliett" => "Sunset",
        "Pitt" => "Pearl",
        "Plummet" => "Summit",
        "Port" => "Icebox",
        "Rook" => "Corrode",
        "Triad" => "Haven",
        other => other,
    };
    name.to_string()
}

fn agent_code(pawn_class_last_segment: &str) -> &str {
    match pawn_class_last_segment.find("_PC") {
        Some(i) => &pawn_class_last_segment[..i],
        None => pawn_class_last_segment,
    }
}

pub fn agent_name(pawn_class: &str) -> String {
    let segment = pawn_class.rsplit('/').next().unwrap_or(pawn_class);
    let code = agent_code(segment);
    let name = match code {
        "Aggrobot" => "Gekko",
        "BountyHunter" => "Fade",
        "Breach" => "Breach",
        "Cable" => "Deadlock",
        "Cashew" => "Tejo",
        "Clay" => "Raze",
        "Deadeye" => "Chamber",
        "Grenadier" => "KAY/O",
        "Guide" => "Skye",
        "Gumshoe" => "Cypher",
        "Hunter" => "Sova",
        "Iris" => "Miks",
        "Killjoy" => "Killjoy",
        "Mage" => "Harbor",
        "Nox" => "Vyse",
        "Pandemic" => "Viper",
        "Paprika" => "Hush",
        "Phoenix" => "Phoenix",
        "Pine" => "Veto",
        "Rift" => "Astra",
        "Sarge" => "Brimstone",
        "Sequoia" => "Iso",
        "Smonk" => "Clove",
        "Sprinter" => "Neon",
        "Stealth" => "Yoru",
        "Terra" => "Waylay",
        "Thorne" => "Sage",
        "Vampire" => "Reyna",
        "Wraith" => "Omen",
        "Wushu" => "Jett",
        other => other,
    };
    name.to_string()
}

// ---------------------------------------------------------------------------
// Evaluation core (pure; synthetic inputs in tests drive the same code)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Move {
    t: i64,
    x: f64,
    y: f64,
    z: f64,
    vx: f64,
    vy: f64,
    vz: f64,
}

#[derive(Debug, Clone, Copy)]
struct ShotEv {
    t: i64,
    pos: [f64; 3],
    pitch: f64,
    yaw: f64,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct Counts {
    first_shots: u32,
    first_hits: u32,
    steady: u32,
    follow_shots: u32,
    follow_hits: u32,
    late_fix: u32,
}

struct EvalData {
    teams: Vec<u8>,
    moves: Vec<Vec<Move>>,
    deaths: Vec<Vec<i64>>,
    rounds: Vec<(i64, i64)>,
    foe_pair_times: HashMap<(usize, usize), Vec<i64>>,
    gun_pair_times: HashMap<(usize, usize), Vec<i64>>,
}

fn next_burst_number(prev_t: Option<i64>, prev_n: u32, t: i64) -> u32 {
    match prev_t {
        None => 1,
        Some(p) if t - p > GAP_MS => 1,
        Some(_) => prev_n + 1,
    }
}

fn round_of(rounds: &[(i64, i64)], t: i64) -> Option<usize> {
    rounds.iter().position(|&(a, b)| a <= t && t < b)
}

fn move_at(moves: &[Move], t: i64) -> Option<&Move> {
    if moves.is_empty() {
        return None;
    }
    let idx = moves.partition_point(|m| m.t <= t);
    let idx = idx.saturating_sub(1).min(moves.len() - 1);
    moves.get(idx)
}

fn near_any(times: &[i64], t: i64, tol: i64, strict: bool) -> bool {
    // times may be unsorted in synthetic inputs; the scan is short either way.
    times.iter().any(|&q| {
        let d = (q - t).abs();
        if strict {
            d < tol
        } else {
            d <= tol
        }
    })
}

fn shot_angle(shot: &ShotEv, enemy: &Move) -> f64 {
    let p = wrap_deg(shot.pitch).to_radians();
    let y = shot.yaw.to_radians();
    let a = [p.cos() * y.cos(), p.cos() * y.sin(), p.sin()];
    let dx = enemy.x - shot.pos[0];
    let dy = enemy.y - shot.pos[1];
    let d = dx.hypot(dy);
    let yaw_err = wrap_deg(dy.atan2(dx).to_degrees() - a[1].atan2(a[0]).to_degrees());
    let z = shot.pos[2] + a[2] / a[0].hypot(a[1]) * d - enemy.z;
    let pitch_err = (z - AIM_Z).atan2(d).to_degrees();
    yaw_err.hypot(pitch_err)
}

fn pick_target(data: &EvalData, s: usize, shot: &ShotEv, ri: usize) -> Option<usize> {
    let round_start = data.rounds.get(ri).map(|r| r.0).unwrap_or(i64::MIN);
    let mut best: Option<(f64, usize)> = None;
    for en in 0..data.teams.len() {
        if data.teams[en] == data.teams[s] {
            continue;
        }
        let dead_before = data
            .deaths
            .get(en)
            .is_some_and(|ds| ds.iter().any(|&dt| round_start <= dt && dt < shot.t));
        if dead_before {
            continue;
        }
        let Some(enemy_move) = data
            .moves
            .get(en)
            .and_then(|mv| move_at(mv, shot.t - LAG_MS))
        else {
            continue;
        };
        let ang = shot_angle(shot, enemy_move);
        if ang <= MAX_DEG && best.is_none_or(|(b, _)| ang < b) {
            best = Some((ang, en));
        }
    }
    best.map(|(_, en)| en)
}

fn is_hit(data: &EvalData, s: usize, en: usize, t: i64) -> bool {
    data.gun_pair_times
        .get(&(s, en))
        .is_some_and(|times| near_any(times, t, HIT_TOL_MS, false))
}

fn is_real_fight(data: &EvalData, s: usize, en: usize, t: i64) -> bool {
    let key = if s < en { (s, en) } else { (en, s) };
    data.foe_pair_times
        .get(&key)
        .is_some_and(|times| near_any(times, t, REAL_FIGHT_MS, true))
}

fn evaluate_player(
    data: &EvalData,
    s: usize,
    events: &[ShotEv],
    kinds: &HashMap<i64, Kind>,
) -> Counts {
    #[derive(Clone, Copy)]
    struct Burst {
        real: bool,
        first_hit: bool,
        late: bool,
    }
    fn close(counts: &mut Counts, burst: Option<Burst>) {
        if let Some(b) = burst {
            if b.real && !b.first_hit && b.late {
                counts.late_fix += 1;
            }
        }
    }

    let mut counts = Counts::default();
    let mut burst: Option<Burst> = None;
    let mut prev_t: Option<i64> = None;
    let mut prev_n: u32 = 0;
    for ev in events {
        let t = ev.t;
        let n = next_burst_number(prev_t, prev_n, t);
        prev_t = Some(t);
        prev_n = n;
        let ri = round_of(&data.rounds, t);
        let kind = kinds.get(&t).copied();
        if n == 1 {
            close(&mut counts, burst.take());
        }
        let (Some(ri), Some(kind)) = (ri, kind) else {
            continue;
        };
        if kind.excluded() {
            continue;
        }
        let Some(en) = pick_target(data, s, ev, ri) else {
            continue;
        };
        let real = is_real_fight(data, s, en, t);
        let hit = is_hit(data, s, en, t);
        if n == 1 {
            burst = Some(Burst {
                real,
                first_hit: hit,
                late: false,
            });
            if real {
                counts.first_shots += 1;
                if hit {
                    counts.first_hits += 1;
                }
                let steady = data
                    .moves
                    .get(s)
                    .and_then(|mv| move_at(mv, t))
                    .is_some_and(|m| {
                        m.vx.hypot(m.vy) / kind.run_speed() <= DEADZONE && m.vz.abs() < 50.0
                    });
                if steady {
                    counts.steady += 1;
                }
            }
        } else if (2..=4).contains(&n) {
            if burst.is_some_and(|_| hit) {
                if let Some(b) = burst.as_mut() {
                    b.late = true;
                }
            }
            if real {
                counts.follow_shots += 1;
                if hit {
                    counts.follow_hits += 1;
                }
            }
        }
    }
    close(&mut counts, burst);
    counts
}

// ---------------------------------------------------------------------------
// Streaming collector over one replay
// ---------------------------------------------------------------------------

const BOMB_PLAYER_STATE: &str = "/Game/GameModes/Bomb/BombPlayerState.BombPlayerState_C";
const SWIFT_PLAYER_STATE: &str = "/Game/GameModes/_Development/Swiftplay_EndOfRoundCredits/Swiftplay_EoRCredits_PlayerState.Swiftplay_EoRCredits_PlayerState_C";

fn is_player_state_group(group_path: &str) -> bool {
    group_path == BOMB_PLAYER_STATE || group_path == SWIFT_PLAYER_STATE
}

#[derive(Default)]
struct PlayerRaw {
    subject: Option<String>,
    pawns: Vec<u32>,
}

#[derive(Clone)]
struct RawDamage {
    t: i64,
    point: bool,
    victim_actor: u32,
    damager_state: Option<i64>,
    weapon_guid: Option<i64>,
    killed: Option<bool>,
}

struct CurDamage {
    key: (u32, u32, u32, Option<u32>, bool),
    t: i64,
    victim_actor: u32,
    params: HashSet<String>,
    damager_state: Option<i64>,
    weapon_guid: Option<i64>,
    killed: Option<bool>,
}

#[derive(Clone, Copy)]
struct GunEvent {
    t: i64,
    pawn: Option<u32>,
    pos: [f64; 3],
    pitch: f64,
    yaw: f64,
}

struct CurGun {
    key: (u32, Option<u32>),
    t: i64,
    keys: HashSet<String>,
    vector_values: Option<String>,
    object_values: Option<String>,
    pos248: Option<String>,
    rot249: Option<String>,
}

struct Meta {
    friendly_name: String,
    ticks: i64,
    build: String,
    level: String,
}

/// (time, packet, pos xyz, vel xyz) as decoded.
type RawMove = (i64, u32, f32, f32, f32, f32, f32, f32);

#[derive(Default)]
struct Collector {
    meta: Option<Meta>,
    players: HashMap<u32, PlayerRaw>,
    pawn_claim_states: HashMap<u32, HashSet<u32>>,
    team_raw: HashMap<u32, Vec<u8>>,
    phase_events: Vec<(i64, i64)>,
    raw_damages: Vec<RawDamage>,
    cur_damage: Option<CurDamage>,
    auth_rows: Vec<(i64, u32, Option<i64>)>,
    owner_rows: Vec<(i64, u32, i64)>,
    equip_rows: Vec<(i64, u32, i64)>,
    gun_events: Vec<GunEvent>,
    cur_gun: Option<CurGun>,
    moves_by_guid: HashMap<u32, Vec<RawMove>>,
    cls_last: HashMap<u32, String>,
    cls_unique: HashMap<u32, Option<String>>,
}

impl Collector {
    fn on_field(&mut self, f: &FieldRecord) {
        let Some(name) = f.field_name.as_deref() else {
            return;
        };
        let t = i64::from(f.time_ms);

        if is_player_state_group(&f.group_path) {
            match name {
                "Subject" => {
                    if let Some(s) = &f.value_str {
                        self.players.entry(f.actor_net_guid).or_default().subject = Some(s.clone());
                    }
                }
                "SpawnedCharacter" => {
                    if let Some(v) = f.value_i64.filter(|v| *v != 0) {
                        if let Ok(g) = u32::try_from(v) {
                            let entry = self.players.entry(f.actor_net_guid).or_default();
                            entry.pawns.retain(|&x| x != g);
                            entry.pawns.push(g);
                            self.pawn_claim_states
                                .entry(g)
                                .or_default()
                                .insert(f.actor_net_guid);
                        }
                    }
                }
                _ => {}
            }
        }

        match name {
            "AssignedTeamState" => {
                let raw = f.raw_bits.as_ref().map(|b| b.to_vec()).unwrap_or_default();
                self.team_raw.insert(f.actor_net_guid, raw);
            }
            "MulticastSetPhase.NewPhase" => {
                if let Some(v) = f.value_i64 {
                    self.phase_events.push((v, t));
                }
            }
            "AuthResourceAmount" => {
                if let Some(o) = f.object_net_guid {
                    self.auth_rows.push((t, o, f.value_i64));
                }
            }
            "Owner" | "Instigator" => {
                if let Some(v) = f.value_i64 {
                    self.owner_rows.push((t, f.actor_net_guid, v));
                }
            }
            "CurrentEquippable" | "NewCurrentEquippable" => {
                if let Some(v) = f.value_i64 {
                    self.equip_rows.push((t, f.actor_net_guid, v));
                }
            }
            _ => {}
        }

        if let Some(rest) = name.strip_prefix("MulticastNotifyDamage_") {
            if let Some((func, param)) = rest.split_once('.') {
                if matches!(func, "Point" | "Base") {
                    self.on_damage_field(f, func == "Point", param, t);
                }
            }
        }

        if let Some(suffix) = name.strip_prefix("ReplayPlayContinuousEffectAtLocation.") {
            self.on_gun_field(f, suffix, t);
        }
    }

    fn on_damage_field(&mut self, f: &FieldRecord, point: bool, param: &str, t: i64) {
        let key = (
            f.packet_id,
            f.channel_index,
            f.actor_net_guid,
            f.object_net_guid,
            point,
        );
        let repeat = self
            .cur_damage
            .as_ref()
            .is_some_and(|c| c.key == key && c.params.contains(param));
        if self.cur_damage.is_none()
            || self.cur_damage.as_ref().is_some_and(|c| c.key != key)
            || repeat
        {
            self.finish_damage();
            self.cur_damage = Some(CurDamage {
                key,
                t,
                victim_actor: f.actor_net_guid,
                params: HashSet::new(),
                damager_state: None,
                weapon_guid: None,
                killed: None,
            });
        }
        let cur = self.cur_damage.as_mut().expect("just set");
        cur.params.insert(param.to_string());
        match param {
            "DamagerPlayerState" => cur.damager_state = f.value_i64,
            "EquippableUsed" => cur.weapon_guid = f.value_i64,
            "bDamageKilledTarget" => cur.killed = f.value_bool,
            _ => {}
        }
    }

    fn finish_damage(&mut self) {
        if let Some(cur) = self.cur_damage.take() {
            self.raw_damages.push(RawDamage {
                t: cur.t,
                point: cur.key.4,
                victim_actor: cur.victim_actor,
                damager_state: cur.damager_state,
                weapon_guid: cur.weapon_guid,
                killed: cur.killed,
            });
        }
    }

    fn on_gun_field(&mut self, f: &FieldRecord, suffix: &str, t: i64) {
        let key = (f.packet_id, f.object_net_guid);
        let repeat = self
            .cur_gun
            .as_ref()
            .is_some_and(|c| c.key == key && c.keys.contains(suffix));
        if self.cur_gun.is_none() || self.cur_gun.as_ref().is_some_and(|c| c.key != key) || repeat {
            self.finish_gun();
            self.cur_gun = Some(CurGun {
                key,
                t,
                keys: HashSet::new(),
                vector_values: None,
                object_values: None,
                pos248: None,
                rot249: None,
            });
        }
        let cur = self.cur_gun.as_mut().expect("just set");
        cur.keys.insert(suffix.to_string());
        match suffix {
            "VectorValues" => cur.vector_values = f.value_str.clone(),
            "ObjectValues" => cur.object_values = f.value_str.clone(),
            "248" => cur.pos248 = f.value_str.clone(),
            "249" => cur.rot249 = f.value_str.clone(),
            _ => {}
        }
    }

    fn finish_gun(&mut self) {
        let Some(cur) = self.cur_gun.take() else {
            return;
        };
        let Some(vv) = cur.vector_values.as_deref() else {
            return;
        };
        if !vv.contains("\"tag\":517") {
            return;
        }
        let (Some(obj_str), Some(pos_str), Some(rot_str)) = (
            cur.object_values.as_deref(),
            cur.pos248.as_deref(),
            cur.rot249.as_deref(),
        ) else {
            return;
        };
        let pos = parse_pos(pos_str);
        let rot = parse_rot(rot_str);
        let (Some(pos), Some((pitch, yaw))) = (pos, rot) else {
            return;
        };
        let pawn = parse_object_tag(obj_str, 558);
        self.gun_events.push(GunEvent {
            t: cur.t,
            pawn,
            pos,
            pitch,
            yaw,
        });
    }
}

fn parse_pos(s: &str) -> Option<[f64; 3]> {
    let inner = s.trim_matches(|c| c == '(' || c == ')');
    let mut parts = inner.split(',');
    let x: f64 = parts.next()?.trim().parse().ok()?;
    let y: f64 = parts.next()?.trim().parse().ok()?;
    let z: f64 = parts.next()?.trim().parse().ok()?;
    Some([x, y, z])
}

fn parse_rot(s: &str) -> Option<(f64, f64)> {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() < 5 {
        return None;
    }
    let inner: String = chars[4..chars.len() - 1].iter().collect();
    let mut parts = inner.split(',');
    let pitch: f64 = parts.next()?.trim().parse().ok()?;
    let yaw: f64 = parts.next()?.trim().parse().ok()?;
    Some((pitch, yaw))
}

fn parse_object_tag(s: &str, tag: u64) -> Option<u32> {
    let value: serde_json::Value = serde_json::from_str(s).ok()?;
    let arr = value.as_array()?;
    for item in arr {
        if item.get("tag").and_then(|v| v.as_u64()) == Some(tag) {
            let v = item.get("value")?;
            if let Some(u) = v.as_u64() {
                return u32::try_from(u).ok();
            }
            if let Some(i) = v.as_i64() {
                return u32::try_from(i).ok();
            }
        }
    }
    None
}

#[derive(Clone)]
struct ResolvedDamage {
    t: i64,
    damager: usize,
    victim: usize,
    point: bool,
    kind: Option<Kind>,
    killed: bool,
}

pub fn analyze(path: &Path) -> Result<MatchSummary, String> {
    let mut col = Collector::default();
    let summary = ReplayReader::new()
        .read_path(path, |event| -> Result<(), String> {
            match event {
                ReplayEvent::Metadata(meta) => {
                    col.meta = Some(Meta {
                        friendly_name: meta.info.friendly_name.clone(),
                        ticks: meta.info.timestamp,
                        build: meta.header.replay_version.branch.clone(),
                        level: meta
                            .header
                            .level_names_and_times
                            .first()
                            .map(|(name, _)| name.clone())
                            .unwrap_or_default(),
                    });
                }
                ReplayEvent::Records(batch) => {
                    for f in batch.fields {
                        col.on_field(f);
                    }
                    for m in batch.movement {
                        col.moves_by_guid
                            .entry(m.character_net_guid)
                            .or_default()
                            .push((
                                i64::from(m.time_ms),
                                m.packet_id,
                                m.pos_x,
                                m.pos_y,
                                m.pos_z,
                                m.vel_x,
                                m.vel_y,
                                m.vel_z,
                            ));
                    }
                    for a in batch.actors {
                        if let Some(cp) = &a.class_path {
                            col.cls_last.insert(a.actor_net_guid, cp.clone());
                            if !cp.is_empty() {
                                match col.cls_unique.get_mut(&a.actor_net_guid) {
                                    None => {
                                        col.cls_unique.insert(a.actor_net_guid, Some(cp.clone()));
                                    }
                                    Some(existing) => {
                                        if existing.as_deref() != Some(cp.as_str()) {
                                            *existing = None;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
            Ok(())
        })
        .map_err(|_| READ_FAILED.to_string())?;

    col.finish_damage();
    col.finish_gun();

    let meta = col.meta.ok_or_else(|| READ_FAILED.to_string())?;

    // Players in manifest order: subject present, ascending player-state guid.
    let mut raw_players: Vec<(u32, PlayerRaw)> = col
        .players
        .into_iter()
        .filter(|(_, p)| p.subject.is_some())
        .collect();
    raw_players.sort_unstable_by_key(|(guid, _)| *guid);
    if raw_players.len() != 10 {
        return Err(UNSUPPORTED_MODE.to_string());
    }
    let n = raw_players.len();
    let subjects: Vec<String> = raw_players
        .iter()
        .map(|(_, p)| p.subject.clone().unwrap_or_default())
        .collect();
    let subject_of_state: HashMap<u32, usize> = raw_players
        .iter()
        .enumerate()
        .map(|(i, (guid, _))| (*guid, i))
        .collect();

    // Unambiguous pawn -> subject bodies.
    let mut pawn_subjects: HashMap<u32, HashSet<usize>> = HashMap::new();
    for (i, (_, p)) in raw_players.iter().enumerate() {
        for &g in &p.pawns {
            pawn_subjects.entry(g).or_default().insert(i);
        }
    }
    let mut body_of_pawn: HashMap<u32, usize> = HashMap::new();
    for (g, subs) in &pawn_subjects {
        let states_len = col.pawn_claim_states.get(g).map_or(1, HashSet::len);
        if subs.len() == 1 && states_len == 1 {
            if let Some(&idx) = subs.iter().next() {
                body_of_pawn.insert(*g, idx);
            }
        }
    }

    // Teams: exactly two distinct raw values; the smaller sorts to 0.
    let mut team_raws: Vec<Vec<u8>> = Vec::with_capacity(n);
    for (guid, _) in &raw_players {
        let raw = col
            .team_raw
            .get(guid)
            .ok_or_else(|| UNSUPPORTED_MODE.to_string())?;
        team_raws.push(raw.clone());
    }
    let mut distinct = team_raws.clone();
    distinct.sort();
    distinct.dedup();
    if distinct.len() != 2 {
        return Err(UNSUPPORTED_MODE.to_string());
    }
    let teams: Vec<u8> = team_raws
        .iter()
        .map(|raw| if *raw == distinct[0] { 0 } else { 1 })
        .collect();

    // Round windows from phase events (first of each phase in a round kept).
    #[derive(Default)]
    struct RoundPhases {
        reset: Option<i64>,
        start: Option<i64>,
        buy_end: Option<i64>,
        post: Option<i64>,
        side: Option<i64>,
    }
    let mut raw_rounds: Vec<RoundPhases> = Vec::new();
    for (phase, t) in &col.phase_events {
        let slot = match phase {
            2 => 0,
            3 => 1,
            4 => 2,
            5 => 3,
            6 => 4,
            _ => continue,
        };
        if *phase == 2 || raw_rounds.is_empty() {
            raw_rounds.push(RoundPhases::default());
        }
        let last = raw_rounds.last_mut().expect("just ensured");
        let field = match slot {
            0 => &mut last.reset,
            1 => &mut last.start,
            3 => &mut last.post,
            4 => &mut last.side,
            _ => &mut last.buy_end,
        };
        if field.is_none() {
            *field = Some(*t);
        }
    }
    if raw_rounds.last().is_some_and(|r| r.start.is_none()) {
        raw_rounds.pop();
    }
    let mut rounds: Vec<(i64, i64)> = Vec::new();
    for r in &raw_rounds {
        let Some(buy) = r.buy_end.filter(|v| *v != 0) else {
            continue;
        };
        let end = r
            .post
            .filter(|v| *v != 0)
            .or_else(|| r.reset.map(|v| v + 200_000));
        let Some(end) = end else { continue };
        rounds.push((buy, end));
    }
    if rounds.is_empty() {
        return Err(UNSUPPORTED_MODE.to_string());
    }

    // Movement per subject, sorted by (time, packet) stably.
    let mut moves: Vec<Vec<(i64, u32, Move)>> = vec![Vec::new(); n];
    for (guid, samples) in &col.moves_by_guid {
        if let Some(&idx) = body_of_pawn.get(guid) {
            for &(t, packet, x, y, z, vx, vy, vz) in samples {
                moves[idx].push((
                    t,
                    packet,
                    Move {
                        t,
                        x: f64::from(x),
                        y: f64::from(y),
                        z: f64::from(z),
                        vx: f64::from(vx),
                        vy: f64::from(vy),
                        vz: f64::from(vz),
                    },
                ));
            }
        }
    }
    let moves: Vec<Vec<Move>> = moves
        .into_iter()
        .map(|mut v| {
            v.sort_by_key(|(t, packet, _)| (*t, *packet));
            v.into_iter().map(|(_, _, m)| m).collect()
        })
        .collect();

    // Damage resolved to subjects.
    let mut resolved: Vec<ResolvedDamage> = Vec::new();
    let mut deaths: Vec<Vec<i64>> = vec![Vec::new(); n];
    for d in &col.raw_damages {
        let Some(&victim) = body_of_pawn.get(&d.victim_actor) else {
            continue;
        };
        let Some(state) = d.damager_state.filter(|v| *v != 0) else {
            continue;
        };
        let Ok(state_guid) = u32::try_from(state) else {
            continue;
        };
        let Some(&damager) = subject_of_state.get(&state_guid) else {
            continue;
        };
        let weapon_path: Option<String> = d
            .weapon_guid
            .filter(|v| *v != 0)
            .and_then(|v| u32::try_from(v).ok())
            .and_then(|g| col.cls_unique.get(&g).cloned().flatten());
        let kind = weapon_path.as_deref().and_then(weapon_kind);
        let killed = d.killed.unwrap_or(false);
        if killed {
            deaths[victim].push(d.t);
        }
        resolved.push(ResolvedDamage {
            t: d.t,
            damager,
            victim,
            point: d.point,
            kind,
            killed,
        });
    }

    let mut foe_pair_times: HashMap<(usize, usize), Vec<i64>> = HashMap::new();
    let mut gun_pair_times: HashMap<(usize, usize), Vec<i64>> = HashMap::new();
    for d in &resolved {
        if teams[d.damager] == teams[d.victim] {
            continue;
        }
        let key = if d.damager < d.victim {
            (d.damager, d.victim)
        } else {
            (d.victim, d.damager)
        };
        foe_pair_times.entry(key).or_default().push(d.t);
        if d.point && d.kind.is_some() {
            gun_pair_times
                .entry((d.damager, d.victim))
                .or_default()
                .push(d.t);
        }
    }
    for v in foe_pair_times
        .values_mut()
        .chain(gun_pair_times.values_mut())
    {
        v.sort_unstable();
    }

    // Shot kinds from magazine ammo drops.
    let mut outer_of_mag: HashMap<u32, u32> = HashMap::new();
    for g in &summary.net_guids {
        if g.path == "MagazineAmmo" {
            if let Some(outer) = g.outer_net_guid {
                outer_of_mag.insert(g.net_guid, outer);
            }
        }
    }
    let mut auth: Vec<(i64, u32, Option<i64>)> = col
        .auth_rows
        .iter()
        .copied()
        .filter(|(_, obj, _)| outer_of_mag.contains_key(obj))
        .collect();
    auth.sort_by_key(|(t, _, _)| *t); // stable

    let mut holders: HashMap<u32, Vec<(i64, usize)>> = HashMap::new();
    let mut owner_sorted = col.owner_rows.clone();
    owner_sorted.sort_by_key(|(t, _, _)| *t); // stable
    for (t, gun, v) in &owner_sorted {
        if let Ok(pawn) = u32::try_from(*v) {
            if let Some(&idx) = body_of_pawn.get(&pawn) {
                holders.entry(*gun).or_default().push((*t, idx));
            }
        }
    }
    for (t, actor, v) in &col.equip_rows {
        if *v == 0 {
            continue;
        }
        if let (Some(&idx), Ok(gun)) = (body_of_pawn.get(actor), u32::try_from(*v)) {
            holders.entry(gun).or_default().push((*t, idx));
        }
    }
    for v in holders.values_mut() {
        v.sort_by_key(|(t, _)| *t); // stable
    }

    let mut kinds_per: Vec<HashMap<i64, Kind>> = vec![HashMap::new(); n];
    {
        let mut last_ammo: HashMap<u32, i64> = HashMap::new();
        for (t, obj, v_opt) in &auth {
            let Some(v) = *v_opt else { continue };
            let prev = last_ammo.insert(*obj, v);
            let Some(p) = prev else { continue };
            if v >= p || p - v > 3 {
                continue;
            }
            let gun = outer_of_mag[obj];
            let who = holders.get(&gun).and_then(|hs| {
                let n = hs.partition_point(|(tt, _)| *tt <= t + 50);
                hs.get(n.saturating_sub(1))
                    .filter(|_| n > 0)
                    .map(|(_, idx)| *idx)
            });
            let Some(who) = who else { continue };
            let kind = weapon_kind(col.cls_last.get(&gun).map_or("", String::as_str));
            if let Some(kind) = kind {
                kinds_per[who].insert(*t, kind);
            }
        }
    }

    // Gun shot events per subject, stably sorted by time.
    let mut events_per: Vec<Vec<ShotEv>> = vec![Vec::new(); n];
    for ev in &col.gun_events {
        if let Some(&idx) = ev.pawn.and_then(|g| body_of_pawn.get(&g)) {
            events_per[idx].push(ShotEv {
                t: ev.t,
                pos: ev.pos,
                pitch: ev.pitch,
                yaw: ev.yaw,
            });
        }
    }
    for v in &mut events_per {
        v.sort_by_key(|e| e.t); // stable
    }

    let eval = EvalData {
        teams: teams.clone(),
        moves,
        deaths: deaths.clone(),
        rounds: rounds.clone(),
        foe_pair_times,
        gun_pair_times,
    };

    let mut players: Vec<MatchPlayer> = Vec::with_capacity(n);
    for idx in 0..n {
        let counts = evaluate_player(&eval, idx, &events_per[idx], &kinds_per[idx]);
        let kills = resolved
            .iter()
            .filter(|d| d.killed && d.damager == idx && teams[d.victim] != teams[idx])
            .count() as u32;
        let final_pawn = raw_players[idx].1.pawns.last().copied();
        let pawn_class = final_pawn
            .and_then(|g| col.cls_last.get(&g))
            .map_or("", String::as_str);
        players.push(MatchPlayer {
            subject: subjects[idx].clone(),
            agent: agent_name(pawn_class),
            team: teams[idx],
            kills,
            deaths: deaths[idx].len() as u32,
            first_shots: counts.first_shots,
            first_hits: counts.first_hits,
            steady: counts.steady,
            follow_shots: counts.follow_shots,
            follow_hits: counts.follow_hits,
            late_fix: counts.late_fix,
        });
    }

    let id = if meta.friendly_name.is_empty() {
        path.file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
    } else {
        meta.friendly_name.clone()
    };

    Ok(MatchSummary {
        id,
        played_at_ms: ticks_to_ms(meta.ticks),
        map: map_name(&meta.level),
        build: meta.build.clone(),
        rounds: rounds.len() as u32,
        players,
    })
}

/// One JSON line for the `--analyze-replay` child mode.
pub fn analyze_replay_line(path: &Path) -> String {
    match analyze(path) {
        Ok(summary) => serde_json::json!({ "ok": summary }).to_string(),
        Err(code) => serde_json::json!({ "error": code }).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mv(t: i64, x: f64, y: f64, z: f64, vx: f64, vy: f64, vz: f64) -> Move {
        Move {
            t,
            x,
            y,
            z,
            vx,
            vy,
            vz,
        }
    }

    fn shot(t: i64) -> ShotEv {
        ShotEv {
            t,
            pos: [0.0, 0.0, 76.0],
            pitch: 0.0,
            yaw: 0.0,
        }
    }

    fn two_player_data() -> EvalData {
        EvalData {
            teams: vec![0, 1],
            moves: vec![
                vec![mv(0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)],
                vec![mv(0, 1000.0, 0.0, 0.0, 0.0, 0.0, 0.0)],
            ],
            deaths: vec![vec![], vec![]],
            rounds: vec![(0, 100_000)],
            foe_pair_times: HashMap::from([((0, 1), vec![1000])]),
            gun_pair_times: HashMap::new(),
        }
    }

    #[test]
    fn burst_numbering_resets_only_after_the_gap() {
        assert_eq!(next_burst_number(None, 0, 1000), 1);
        assert_eq!(next_burst_number(Some(1000), 1, 1500), 2);
        assert_eq!(next_burst_number(Some(1000), 1, 1501), 1);
        assert_eq!(next_burst_number(Some(1000), 3, 1100), 4);
    }

    #[test]
    fn burst_follow_and_late_fix_counts() {
        let mut data = two_player_data();
        data.gun_pair_times.insert((0, 1), vec![1200, 5000]);
        // Real fight window covers the whole burst via the foe hit at 1000.
        let events = vec![shot(1000), shot(1100), shot(1200), shot(1300), shot(3000)];
        let kinds: HashMap<i64, Kind> = events.iter().map(|e| (e.t, Kind::Rifle)).collect();
        let c = evaluate_player(&data, 0, &events, &kinds);
        // 1000: first, real, miss. 1100/1200/1300: follow, 1200 hits -> late fix.
        // 3000: new burst (gap), real (|3000-1000| = 2000 > 1500, so not real).
        assert_eq!(c.first_shots, 1);
        assert_eq!(c.first_hits, 0);
        assert_eq!(c.steady, 1);
        assert_eq!(c.follow_shots, 3);
        assert_eq!(c.follow_hits, 1);
        assert_eq!(c.late_fix, 1);
    }

    #[test]
    fn hit_and_real_fight_windows() {
        let mut data = two_player_data();
        data.gun_pair_times.insert((0, 1), vec![1040, 2000]);
        data.foe_pair_times.insert((0, 1), vec![2500]);
        assert!(is_hit(&data, 0, 1, 1000));
        assert!(is_hit(&data, 0, 1, 1001));
        assert!(!is_hit(&data, 0, 1, 999));
        assert!(!is_hit(&data, 0, 1, 979));
        assert!(is_real_fight(&data, 0, 1, 2500 + 1499));
        assert!(!is_real_fight(&data, 0, 1, 2500 + 1500));
    }

    #[test]
    fn target_choice_skips_dead_and_far_enemies() {
        let mut data = EvalData {
            teams: vec![0, 1, 1],
            moves: vec![
                vec![mv(0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)],
                vec![mv(0, 1000.0, 0.0, 0.0, 0.0, 0.0, 0.0)],
                vec![mv(0, 1000.0, 100.0, 0.0, 0.0, 0.0, 0.0)],
            ],
            deaths: vec![vec![], vec![900], vec![]],
            rounds: vec![(0, 100_000)],
            foe_pair_times: HashMap::from([((0, 2), vec![1000])]),
            gun_pair_times: HashMap::new(),
        };
        let ev = shot(1000);
        // Closest enemy died earlier this round; the next closest is chosen.
        assert_eq!(pick_target(&data, 0, &ev, 0), Some(2));
        // With nobody dead, the closest enemy wins.
        data.deaths[1].clear();
        assert_eq!(pick_target(&data, 0, &ev, 0), Some(1));
        // An enemy behind the shooter is outside the angle cone.
        data.moves[1] = vec![mv(0, -1000.0, 0.0, 0.0, 0.0, 0.0, 0.0)];
        data.moves[2] = vec![mv(0, -1000.0, 100.0, 0.0, 0.0, 0.0, 0.0)];
        assert_eq!(pick_target(&data, 0, &ev, 0), None);
    }

    #[test]
    fn target_uses_the_lagged_enemy_position() {
        // Enemy teleports at t=950; a shot at 1000 lags 72 ms, so it still
        // aims at the pre-teleport sample and finds no target behind.
        let mut data = two_player_data();
        data.moves[1] = vec![
            mv(0, -1000.0, 0.0, 0.0, 0.0, 0.0, 0.0),
            mv(950, 1000.0, 0.0, 0.0, 0.0, 0.0, 0.0),
        ];
        assert_eq!(pick_target(&data, 0, &shot(1000), 0), None);
        assert_eq!(pick_target(&data, 0, &shot(1100), 0), Some(1));
    }

    #[test]
    fn sniper_first_shot_does_not_open_a_burst() {
        let data = two_player_data();
        let events = vec![shot(1000), shot(1100)];
        let kinds = HashMap::from([(1000, Kind::Sniper), (1100, Kind::Rifle)]);
        let c = evaluate_player(&data, 0, &events, &kinds);
        // Shot 1 is skipped entirely; shot 2 still counts as a follow shot.
        assert_eq!(c.first_shots, 0);
        assert_eq!(c.follow_shots, 1);
        assert_eq!(c.late_fix, 0);
    }

    #[test]
    fn map_and_agent_names() {
        assert_eq!(map_name("/Game/Maps/Duality/Duality"), "Bind");
        assert_eq!(map_name("/Game/Maps/Jam/Jam"), "Lotus");
        assert_eq!(map_name("/Game/Maps/Unknown/Xyz"), "Xyz");
        assert_eq!(agent_name("Paprika_PC.Paprika_PC_C"), "Hush");
        assert_eq!(agent_name("/Game/Agents/Wushu_PC.Wushu_PC_C"), "Jett");
        assert_eq!(agent_name("Something_PC.Something_PC_C"), "Something");
    }

    #[test]
    fn weapon_kinds_and_run_speeds() {
        assert_eq!(
            weapon_kind("/Game/Equippables/Guns/Rifles/AutoRifle"),
            Some(Kind::Rifle)
        );
        assert_eq!(
            weapon_kind("/Game/Equippables/Guns/Sniper/Sniper"),
            Some(Kind::Sniper)
        );
        assert_eq!(
            weapon_kind("/Game/Equippables/Guns/Shotguns/Shotgun"),
            Some(Kind::Shotgun)
        );
        assert_eq!(
            weapon_kind("/Game/Equippables/Guns/Sidearms/Pistol"),
            Some(Kind::Pistol)
        );
        assert_eq!(
            weapon_kind("/Game/Equippables/Guns/Mystery/Gun_X"),
            Some(Kind::Other)
        );
        assert_eq!(weapon_kind("/Game/Abilities/Know"), None);
        assert_eq!(Kind::Rifle.run_speed(), 540.0);
        assert_eq!(Kind::Smg.run_speed(), 573.75);
    }

    /// Exact parity with the reference oracle (env-gated: never copy a replay,
    /// a subject id or the oracle into the repository).
    #[test]
    #[ignore]
    fn parity_with_oracle() {
        let dir = std::env::var("MATCH_REPLAYS_DIR").expect("MATCH_REPLAYS_DIR set");
        let oracle_path = std::env::var("MATCH_ORACLE").expect("MATCH_ORACLE set");
        let oracle: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&oracle_path).expect("oracle readable"))
                .expect("oracle parses");
        let obj = oracle.as_object().expect("oracle is an object");
        let mut mismatches: Vec<String> = Vec::new();
        for (key, entry) in obj {
            let id = entry["id"].as_str().expect("oracle id");
            let path = Path::new(&dir).join(format!("{id}.vrf"));
            let summary = match analyze(&path) {
                Ok(s) => s,
                Err(e) => {
                    mismatches.push(format!("{key}: analyze failed: {e}"));
                    continue;
                }
            };
            let cmp = |label: &str,
                       got: &dyn std::fmt::Display,
                       want: &dyn std::fmt::Display,
                       mismatches: &mut Vec<String>| {
                if got.to_string() != want.to_string() {
                    mismatches.push(format!("{key}: {label} got {got} want {want}"));
                }
            };
            cmp("id", &summary.id, &id.to_string(), &mut mismatches);
            let want_ms = ticks_to_ms(entry["timestamp_ticks"].as_i64().expect("ticks"));
            cmp(
                "playedAtMs",
                &summary.played_at_ms,
                &want_ms,
                &mut mismatches,
            );
            cmp(
                "rounds",
                &summary.rounds,
                &entry["rounds"].as_u64().expect("rounds"),
                &mut mismatches,
            );
            let level = entry["level"][0]["name"].as_str().expect("level name");
            cmp("map", &summary.map, &map_name(level), &mut mismatches);
            if summary.players.len() != 10 {
                mismatches.push(format!(
                    "{key}: players got {} want 10",
                    summary.players.len()
                ));
            }
            let want_players = entry["players"].as_array().expect("oracle players");
            for (i, wp) in want_players.iter().enumerate() {
                let subject = wp["subject"].as_str().expect("subject");
                let Some(got) = summary.players.iter().find(|p| p.subject == subject) else {
                    mismatches.push(format!("{key}: player {i} missing"));
                    continue;
                };
                let pawn_class = wp["pawn_class"].as_str().expect("pawn_class");
                cmp(
                    &format!("player {i} agent"),
                    &got.agent,
                    &agent_name(pawn_class),
                    &mut mismatches,
                );
                for (label, gv, wv) in [
                    (
                        "kills",
                        got.kills as u64,
                        wp["kills"].as_u64().expect("kills"),
                    ),
                    (
                        "deaths",
                        got.deaths as u64,
                        wp["deaths"].as_u64().expect("deaths"),
                    ),
                    (
                        "firstShots",
                        got.first_shots as u64,
                        wp["firstShots"].as_u64().expect("firstShots"),
                    ),
                    (
                        "firstHits",
                        got.first_hits as u64,
                        wp["firstHits"].as_u64().expect("firstHits"),
                    ),
                    (
                        "steady",
                        got.steady as u64,
                        wp["steady"].as_u64().expect("steady"),
                    ),
                    (
                        "followShots",
                        got.follow_shots as u64,
                        wp["followShots"].as_u64().expect("followShots"),
                    ),
                    (
                        "followHits",
                        got.follow_hits as u64,
                        wp["followHits"].as_u64().expect("followHits"),
                    ),
                    (
                        "lateFix",
                        got.late_fix as u64,
                        wp["lateFix"].as_u64().expect("lateFix"),
                    ),
                ] {
                    cmp(&format!("player {i} {label}"), &gv, &wv, &mut mismatches);
                }
            }
            // Team grouping must agree even though the 0/1 numbering is ours.
            for (i, a) in want_players.iter().enumerate() {
                for (j, b) in want_players.iter().enumerate().skip(i + 1) {
                    let ga = summary
                        .players
                        .iter()
                        .find(|p| p.subject == a["subject"].as_str().expect("subject"));
                    let gb = summary
                        .players
                        .iter()
                        .find(|p| p.subject == b["subject"].as_str().expect("subject"));
                    if let (Some(ga), Some(gb)) = (ga, gb) {
                        let want_same = a["team"] == b["team"];
                        let got_same = ga.team == gb.team;
                        if want_same != got_same {
                            mismatches.push(format!("{key}: team grouping players {i},{j}"));
                        }
                    }
                }
            }
        }
        assert!(
            mismatches.is_empty(),
            "{} mismatches:\n{}",
            mismatches.len(),
            mismatches.join("\n")
        );
    }
}
