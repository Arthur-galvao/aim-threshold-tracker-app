import { useEffect, useState } from "react";
import { CheckCircle, Crosshair, Lightning, ShieldStar } from "@phosphor-icons/react";
import type { BossComponent, BossState } from "@/lib/game";
import { useI18n, type Key } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface BossEntityProps {
  boss: BossState;
  motionEnabled?: boolean;
  /** Non-null when a fresh hit just landed (triggers recoil + floating damage number). */
  hitEvent?: { id: string; damage: number } | null;
  className?: string;
}

type DamageStage = "healthy" | "wounded" | "critical" | "defeated";

function stageFor(boss: BossState): DamageStage {
  if (boss.defeated || boss.hpRemaining <= 0) return "defeated";
  if (boss.hpRemaining <= 4) return "critical";
  if (boss.hpRemaining <= 8) return "wounded";
  return "healthy";
}

const BOSS_NAME_KEY: Record<BossComponent, Key> = {
  ad: "today.boss.name.ad",
  da: "today.boss.name.da",
  aim: "today.boss.name.aim",
  consistency: "today.boss.name.consistency",
};

const BOSS_WEAKNESS_KEY: Record<BossComponent, Key> = {
  ad: "today.boss.weakness.ad",
  da: "today.boss.weakness.da",
  aim: "today.boss.weakness.aim",
  consistency: "today.boss.weakness.consistency",
};

const STAGE_LABEL_KEY: Record<DamageStage, Key> = {
  healthy: "today.boss.statusHealthy",
  wounded: "today.boss.statusWounded",
  critical: "today.boss.statusCritical",
  defeated: "today.boss.statusDefeated",
};

function BossArtwork({
  component,
  stage,
  motionEnabled,
}: {
  component: BossComponent;
  stage: DamageStage;
  motionEnabled: boolean;
}) {
  const isDefeated = stage === "defeated";
  const isCritical = stage === "critical";
  const isWounded = stage === "wounded" || isCritical;

  // Color tokens stay harmonious with all four themes while signaling boss damage clearly
  const coreColor = isDefeated
    ? "var(--emerald)"
    : isCritical
      ? "var(--amber)"
      : "var(--score)";
  const rimColor = isDefeated
    ? "rgb(var(--emerald-rgb) / 0.65)"
    : isCritical
      ? "rgb(var(--red-rgb) / 0.78)"
      : "rgb(var(--score-rgb) / 0.7)";
  const auraColor = isDefeated
    ? "rgb(var(--emerald-rgb) / 0.24)"
    : isCritical
      ? "rgb(var(--red-rgb) / 0.28)"
      : "rgb(var(--score-rgb) / 0.22)";

  const bodyAnimClass = !motionEnabled || isDefeated
    ? ""
    : component === "ad"
      ? "boss-anim-ad"
      : component === "da"
        ? "boss-anim-da"
        : component === "consistency"
          ? "boss-anim-consistency"
          : "";

  const shardSpread = isDefeated ? 16 : isCritical ? 6 : isWounded ? 2.5 : 0;

  return (
    <svg
      viewBox="0 0 220 184"
      role="img"
      aria-hidden="true"
      className={cn(
        "w-full h-full max-h-[172px] overflow-visible select-none",
        isDefeated && motionEnabled && "boss-defeat-settle",
      )}
    >
      <defs>
        <radialGradient id={`boss-aura-${component}-${stage}`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={auraColor} />
          <stop offset="58%" stopColor={auraColor} stopOpacity="0.35" />
          <stop offset="100%" stopColor="transparent" />
        </radialGradient>
        <linearGradient id={`boss-hull-${component}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="rgba(255,255,255,0.28)" />
          <stop offset="45%" stopColor={rimColor} stopOpacity="0.45" />
          <stop offset="100%" stopColor="rgba(6, 10, 22, 0.85)" />
        </linearGradient>
        <linearGradient id={`boss-core-grad-${stage}`} x1="50%" y1="0%" x2="50%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
          <stop offset="55%" stopColor={coreColor} />
          <stop offset="100%" stopColor={rimColor} />
        </linearGradient>
      </defs>

      {/* Atmospheric back aura */}
      <ellipse cx="110" cy="92" rx="84" ry="70" fill={`url(#boss-aura-${component}-${stage})`} />

      {/* Ground/orbit reference ellipse */}
      <ellipse
        cx="110"
        cy="160"
        rx={isDefeated ? 46 : 56}
        ry="7"
        fill={isDefeated ? "rgb(var(--emerald-rgb) / 0.14)" : "rgba(0, 0, 0, 0.36)"}
      />

      <g className={cn(isCritical && motionEnabled && "boss-critical-wrap")}>
        <g className={bodyAnimClass}>
          {component === "ad" && (
            /* A -> D Vortex: asymmetric rightward counter-strafe sentinel */
            <g>
              {/* Outer directional arc */}
              <path
                d="M52 46 A66 66 0 0 1 168 46"
                fill="none"
                stroke={rimColor}
                strokeWidth="1.4"
                strokeDasharray="6 6"
                opacity={isDefeated ? 0.25 : 0.65}
              />
              {/* Trailing left wing (pulls back when damaged) */}
              <polygon
                points="58,64 88,52 78,92 88,132 58,120 44,92"
                fill={`url(#boss-hull-${component})`}
                stroke={rimColor}
                strokeWidth="1.4"
                transform={`translate(${-shardSpread}, ${isDefeated ? 6 : 0})`}
                opacity={isDefeated ? 0.38 : 0.92}
              />
              {/* Leading rightward spear wing */}
              <polygon
                points="116,44 176,92 116,140 132,92"
                fill={`url(#boss-hull-${component})`}
                stroke={coreColor}
                strokeWidth="1.6"
                transform={`translate(${shardSpread}, ${isDefeated ? -5 : 0})`}
                opacity={isDefeated ? 0.42 : 0.96}
              />
              {/* Central crystalline carapace */}
              <polygon
                points="106,36 144,92 106,148 76,92"
                fill={`url(#boss-hull-${component})`}
                stroke="rgba(255,255,255,0.34)"
                strokeWidth="1.5"
                opacity={isDefeated ? 0.32 : 1}
              />
              {/* Kinetic A -> D chevrons inside */}
              {!isDefeated && (
                <g stroke={coreColor} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" fill="none">
                  <polyline points="92,78 106,92 92,106" opacity="0.55" />
                  <polyline points="106,74 124,92 106,110" />
                </g>
              )}
              {/* Core */}
              <polygon
                points="108,78 122,92 108,106 94,92"
                fill={`url(#boss-core-grad-${stage})`}
                opacity={isDefeated ? 0.9 : 0.95}
              />
            </g>
          )}

          {component === "da" && (
            /* D -> A Rebound: mirrored angular leftward sentinel */
            <g>
              <path
                d="M168 138 A66 66 0 0 1 52 138"
                fill="none"
                stroke={rimColor}
                strokeWidth="1.4"
                strokeDasharray="6 6"
                opacity={isDefeated ? 0.25 : 0.65}
              />
              {/* Trailing right fin */}
              <polygon
                points="162,64 132,52 142,92 132,132 162,120 176,92"
                fill={`url(#boss-hull-${component})`}
                stroke={rimColor}
                strokeWidth="1.4"
                transform={`translate(${shardSpread}, ${isDefeated ? 6 : 0})`}
                opacity={isDefeated ? 0.38 : 0.92}
              />
              {/* Leading leftward rebound blade */}
              <polygon
                points="104,44 44,92 104,140 88,92"
                fill={`url(#boss-hull-${component})`}
                stroke={coreColor}
                strokeWidth="1.6"
                transform={`translate(${-shardSpread}, ${isDefeated ? -5 : 0})`}
                opacity={isDefeated ? 0.42 : 0.96}
              />
              {/* Central prism */}
              <polygon
                points="114,36 144,92 114,148 76,92"
                fill={`url(#boss-hull-${component})`}
                stroke="rgba(255,255,255,0.34)"
                strokeWidth="1.5"
                opacity={isDefeated ? 0.32 : 1}
              />
              {/* Kinetic D -> A chevrons */}
              {!isDefeated && (
                <g stroke={coreColor} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" fill="none">
                  <polyline points="128,78 114,92 128,106" opacity="0.55" />
                  <polyline points="114,74 96,92 114,110" />
                </g>
              )}
              <polygon
                points="112,78 126,92 112,106 98,92"
                fill={`url(#boss-core-grad-${stage})`}
              />
            </g>
          )}

          {component === "aim" && (
            /* Steady Eye: articulated reticle-construct with rotating rings */
            <g>
              {/* Outer slow-orbiting calibration ring */}
              <g className={cn(motionEnabled && !isDefeated && "boss-orbit-cw")}>
                <circle
                  cx="110"
                  cy="92"
                  r="60"
                  fill="none"
                  stroke={rimColor}
                  strokeWidth="1.4"
                  strokeDasharray="16 10 4 10"
                  opacity={isDefeated ? 0.25 : 0.72}
                />
                <line x1="110" y1="24" x2="110" y2="36" stroke={coreColor} strokeWidth="2" strokeLinecap="round" />
                <line x1="110" y1="148" x2="110" y2="160" stroke={coreColor} strokeWidth="2" strokeLinecap="round" />
                <line x1="42" y1="92" x2="54" y2="92" stroke={coreColor} strokeWidth="2" strokeLinecap="round" />
                <line x1="166" y1="92" x2="178" y2="92" stroke={coreColor} strokeWidth="2" strokeLinecap="round" />
              </g>

              {/* Inner counter-rotating iris petals */}
              <g className={cn(motionEnabled && !isDefeated && "boss-orbit-ccw")}>
                <polygon
                  points="110,42 124,62 96,62"
                  fill={`url(#boss-hull-${component})`}
                  stroke={rimColor}
                  strokeWidth="1.3"
                  transform={`translate(0, ${-shardSpread})`}
                  opacity={isDefeated ? 0.35 : 0.94}
                />
                <polygon
                  points="110,142 124,122 96,122"
                  fill={`url(#boss-hull-${component})`}
                  stroke={rimColor}
                  strokeWidth="1.3"
                  transform={`translate(0, ${shardSpread})`}
                  opacity={isDefeated ? 0.35 : 0.94}
                />
                <polygon
                  points="60,92 80,78 80,106"
                  fill={`url(#boss-hull-${component})`}
                  stroke={rimColor}
                  strokeWidth="1.3"
                  transform={`translate(${-shardSpread}, 0)`}
                  opacity={isDefeated ? 0.35 : 0.94}
                />
                <polygon
                  points="160,92 140,78 140,106"
                  fill={`url(#boss-hull-${component})`}
                  stroke={rimColor}
                  strokeWidth="1.3"
                  transform={`translate(${shardSpread}, 0)`}
                  opacity={isDefeated ? 0.35 : 0.94}
                />
              </g>

              {/* Central ocular ring + core */}
              <circle
                cx="110"
                cy="92"
                r="26"
                fill="rgba(6, 10, 22, 0.72)"
                stroke={coreColor}
                strokeWidth="1.8"
                opacity={isDefeated ? 0.45 : 1}
              />
              <circle cx="110" cy="92" r={isDefeated ? 11 : 13} fill={`url(#boss-core-grad-${stage})`} />
              <circle cx="110" cy="92" r="4.5" fill="#040711" opacity={isDefeated ? 0.2 : 0.85} />
              <circle cx="114" cy="88" r="2.1" fill="#ffffff" opacity="0.9" />
            </g>
          )}

          {component === "consistency" && (
            /* Cadence Monolith: floating crystalline obelisk + 7 orbital cadence beads */
            <g>
              {/* Orbital cadence ring with 7 day nodes */}
              <g className={cn(motionEnabled && !isDefeated && "boss-orbit-cw")}>
                <circle
                  cx="110"
                  cy="92"
                  r="60"
                  fill="none"
                  stroke={rimColor}
                  strokeWidth="1.2"
                  strokeDasharray="4 8"
                  opacity={isDefeated ? 0.25 : 0.58}
                />
                {Array.from({ length: 7 }).map((_, i) => {
                  const angle = (i / 7) * Math.PI * 2 - Math.PI / 2;
                  const cx = 110 + Math.cos(angle) * 60;
                  const cy = 92 + Math.sin(angle) * 60;
                  return (
                    <circle
                      key={i}
                      cx={cx}
                      cy={cy}
                      r={i % 2 === 0 ? 3.2 : 2.3}
                      fill={coreColor}
                      opacity={isDefeated ? 0.4 : 0.85}
                    />
                  );
                })}
              </g>

              {/* Floating side crystal satellites */}
              <polygon
                points="62,74 72,92 62,110 54,92"
                fill={`url(#boss-hull-${component})`}
                stroke={rimColor}
                strokeWidth="1.3"
                transform={`translate(${-shardSpread}, ${isDefeated ? 8 : 0})`}
                opacity={isDefeated ? 0.35 : 0.9}
              />
              <polygon
                points="158,74 166,92 158,110 148,92"
                fill={`url(#boss-hull-${component})`}
                stroke={rimColor}
                strokeWidth="1.3"
                transform={`translate(${shardSpread}, ${isDefeated ? -8 : 0})`}
                opacity={isDefeated ? 0.35 : 0.9}
              />

              {/* Main faceted obelisk */}
              <polygon
                points="110,28 138,64 132,128 110,152 88,128 82,64"
                fill={`url(#boss-hull-${component})`}
                stroke="rgba(255,255,255,0.34)"
                strokeWidth="1.5"
                opacity={isDefeated ? 0.35 : 1}
              />
              <line x1="110" y1="28" x2="110" y2="152" stroke="rgba(255,255,255,0.16)" strokeWidth="1" />
              {/* Luminous vertical metronome core */}
              <polygon
                points="110,58 122,92 110,124 98,92"
                fill={`url(#boss-core-grad-${stage})`}
              />
            </g>
          )}

          {/* Visible Damage Cracks (wounded + critical) */}
          {isWounded && !isDefeated && (
            <g
              stroke={isCritical ? "var(--amber)" : "rgba(255,255,255,0.75)"}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            >
              <polyline
                points="94,68 103,80 98,93 108,104"
                strokeWidth={isCritical ? 2.2 : 1.5}
                opacity={isCritical ? 0.95 : 0.7}
              />
              <polyline
                points="126,70 118,84 125,95"
                strokeWidth={isCritical ? 2 : 1.3}
                opacity={isCritical ? 0.9 : 0.6}
              />
              {isCritical && (
                <>
                  <polyline points="86,108 101,102 112,118 122,112" stroke="var(--red)" strokeWidth="1.8" opacity="0.9" />
                  <circle cx="80" cy="60" r="2.2" fill="var(--amber)" />
                  <circle cx="146" cy="118" r="2" fill="var(--red)" />
                  <circle cx="142" cy="58" r="1.6" fill="var(--amber)" />
                </>
              )}
            </g>
          )}

          {/* Defeated Victory Halo */}
          {isDefeated && (
            <g>
              <circle
                cx="110"
                cy="92"
                r="38"
                fill="none"
                stroke="var(--emerald)"
                strokeWidth="1.6"
                strokeDasharray="4 6"
                opacity="0.7"
              />
              <path
                d="M99 92.5 L107 100.5 L122 83.5"
                fill="none"
                stroke="#04150e"
                strokeWidth="3.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          )}
        </g>
      </g>
    </svg>
  );
}

export function BossEntity({ boss, motionEnabled = true, hitEvent, className }: BossEntityProps) {
  const { t } = useI18n();
  const stage = stageFor(boss);
  const [activeHit, setActiveHit] = useState<{ id: string; damage: number } | null>(null);

  useEffect(() => {
    if (!hitEvent || hitEvent.damage <= 0) return;
    setActiveHit(hitEvent);
    const timer = window.setTimeout(() => {
      setActiveHit((cur) => (cur?.id === hitEvent.id ? null : cur));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [hitEvent]);

  const ComponentIcon =
    boss.component === "aim"
      ? Crosshair
      : boss.component === "consistency"
        ? ShieldStar
        : Lightning;

  return (
    <div
      className={cn(
        "relative flex flex-col justify-between rounded-tile liquid-well p-4 sm:p-5 overflow-hidden",
        stage === "critical" && "border-amber-edge/70",
        stage === "defeated" && "border-emerald-edge/70",
        className,
      )}
    >
      {/* Top Meta Row */}
      <div className="flex items-start justify-between gap-2 z-10">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-text-faint">
            <ComponentIcon size={12} weight="bold" className={stage === "defeated" ? "text-emerald" : "text-score"} />
            <span>{t("today.boss.label")}</span>
          </div>
          <h2 className="mt-0.5 text-base font-semibold text-text-main truncate">
            {t(BOSS_NAME_KEY[boss.component])}
          </h2>
          <p className="text-[11px] text-text-secondary truncate">
            {t(BOSS_WEAKNESS_KEY[boss.component])}
            {boss.targetRate !== null && (
              <span className="text-text-faint">
                {" · "}
                {t("today.boss.targetRate", { pct: Math.round(boss.targetRate * 100) })}
              </span>
            )}
          </p>
        </div>

        <span
          className={cn(
            "shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border",
            stage === "defeated"
              ? "bg-emerald-soft text-emerald border-emerald-edge"
              : stage === "critical"
                ? "bg-amber-soft text-amber border-amber-edge"
                : "liquid-pill text-text-secondary border-glass-edge",
          )}
        >
          {stage === "defeated" && <CheckCircle size={12} weight="fill" />}
          <span>{t(STAGE_LABEL_KEY[stage])}</span>
        </span>
      </div>

      {/* Boss Visual Stage */}
      <div
        className={cn(
          "relative my-2 flex items-center justify-center min-h-[146px] sm:min-h-[164px]",
          activeHit && motionEnabled && "boss-hit-active",
        )}
      >
        <BossArtwork
          component={boss.component}
          stage={stage}
          motionEnabled={motionEnabled}
        />

        {/* Floating Damage Number on Hit */}
        {activeHit && (
          <div
            key={activeHit.id}
            aria-hidden="true"
            className="boss-damage-pop pointer-events-none absolute top-3 right-5 px-2.5 py-1 rounded-full bg-amber text-base font-mono text-xs font-bold shadow-[0_6px_20px_rgb(var(--amber-rgb)/0.55)]"
          >
            -{activeHit.damage} HP
          </div>
        )}
      </div>

      {/* 12-Segment Crystalline HP Bar */}
      <div className="space-y-2 z-10">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="font-mono tabular font-semibold text-text-main">
            {t("today.boss.hp", { hp: boss.hpRemaining, max: boss.maxHp })}
          </span>
          <span className="text-[11px] text-text-faint font-mono tabular">
            {boss.defeated
              ? t("today.boss.defeated")
              : t("today.boss.damageToday", { n: boss.damageToday })}
          </span>
        </div>

        <div
          role="progressbar"
          aria-label={t(BOSS_NAME_KEY[boss.component])}
          aria-valuemin={0}
          aria-valuemax={boss.maxHp}
          aria-valuenow={boss.hpRemaining}
          className="grid grid-cols-12 gap-1"
        >
          {Array.from({ length: boss.maxHp }).map((_, idx) => {
            const filled = idx < boss.hpRemaining;
            return (
              <span
                key={idx}
                className={cn(
                  "h-2.5 rounded-[4px] transition-all duration-300",
                  filled
                    ? stage === "critical"
                      ? "bg-amber shadow-[0_0_8px_rgb(var(--amber-rgb)/0.5)]"
                      : "bg-score shadow-[0_0_8px_rgb(var(--score-rgb)/0.38)]"
                    : stage === "defeated"
                      ? "bg-emerald/25 border border-emerald-edge/40"
                      : "bg-white/[0.06] border border-white/[0.06]",
                )}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
