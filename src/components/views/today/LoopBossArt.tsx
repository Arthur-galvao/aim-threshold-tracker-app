import { useId } from "react";
import { cn } from "@/lib/utils";

export type BossStage = "healthy" | "wounded" | "critical" | "defeated";

export interface LoopBossArtProps {
  /** Stable variant 0..5 from weekVariant(weekKey). */
  variant: number;
  stage: BossStage;
  motionEnabled?: boolean;
  /** Compact mode for trophy shelf miniatures. */
  trophy?: boolean;
  className?: string;
}

export function bossStageFor(hp: number, defeated: boolean): BossStage {
  if (defeated || hp <= 0) return "defeated";
  if (hp <= 25) return "critical";
  if (hp <= 65) return "wounded";
  return "healthy";
}

export function LoopBossArt({
  variant,
  stage,
  motionEnabled = true,
  trophy = false,
  className,
}: LoopBossArtProps) {
  const uid = useId().replace(/:/g, "");
  const v = ((Math.trunc(variant) % 6) + 6) % 6;
  const isDefeated = stage === "defeated";
  const isCritical = stage === "critical";
  const isWounded = stage === "wounded" || isCritical;
  const animate = motionEnabled && !trophy;

  const coreColor = trophy
    ? "var(--emerald)"
    : isDefeated
      ? "var(--emerald)"
      : isCritical
        ? "var(--amber)"
        : "var(--score)";

  const rimColor = trophy
    ? "rgb(var(--emerald-rgb) / 0.78)"
    : isDefeated
      ? "rgb(var(--emerald-rgb) / 0.68)"
      : isCritical
        ? "rgb(var(--red-rgb) / 0.8)"
        : "rgb(var(--score-rgb) / 0.72)";

  const auraColor = trophy
    ? "rgb(var(--emerald-rgb) / 0.28)"
    : isDefeated
      ? "rgb(var(--emerald-rgb) / 0.24)"
      : isCritical
        ? "rgb(var(--red-rgb) / 0.28)"
        : "rgb(var(--score-rgb) / 0.24)";

  const bodyAnimClass = !animate || isDefeated
    ? ""
    : v === 0
      ? "boss-anim-ad"
      : v === 1
        ? "boss-anim-da"
        : v === 3 || v === 4
          ? "boss-anim-consistency"
          : "";

  const shardSpread = trophy ? 0 : isDefeated ? 15 : isCritical ? 6.5 : isWounded ? 2.5 : 0;

  const auraId = `lb-aura-${uid}`;
  const hullId = `lb-hull-${uid}`;
  const coreId = `lb-core-${uid}`;

  return (
    <svg
      viewBox="0 0 220 184"
      role="img"
      aria-hidden="true"
      className={cn(
        "w-full h-full overflow-visible select-none",
        isDefeated && animate && "boss-defeat-settle",
        className,
      )}
    >
      <defs>
        <radialGradient id={auraId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={auraColor} />
          <stop offset="58%" stopColor={auraColor} stopOpacity="0.32" />
          <stop offset="100%" stopColor="transparent" />
        </radialGradient>
        <linearGradient id={hullId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="rgba(255,255,255,0.3)" />
          <stop offset="45%" stopColor={rimColor} stopOpacity="0.46" />
          <stop offset="100%" stopColor="rgba(6, 10, 22, 0.86)" />
        </linearGradient>
        <linearGradient id={coreId} x1="50%" y1="0%" x2="50%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.96" />
          <stop offset="55%" stopColor={coreColor} />
          <stop offset="100%" stopColor={rimColor} />
        </linearGradient>
      </defs>

      <ellipse cx="110" cy="92" rx="84" ry="70" fill={`url(#${auraId})`} />

      {!trophy && (
        <ellipse
          cx="110"
          cy="160"
          rx={isDefeated ? 46 : 56}
          ry="7"
          fill={isDefeated ? "rgb(var(--emerald-rgb) / 0.16)" : "rgba(0, 0, 0, 0.36)"}
        />
      )}

      <g className={cn(isCritical && animate && "boss-critical-wrap")}>
        <g className={bodyAnimClass}>
          {v === 0 && (
            /* Variant 0: Vortex (angular rightward sentinel) */
            <g>
              <path
                d="M52 46 A66 66 0 0 1 168 46"
                fill="none"
                stroke={rimColor}
                strokeWidth="1.5"
                strokeDasharray="6 6"
                opacity={isDefeated && !trophy ? 0.28 : 0.7}
              />
              <polygon
                points="58,64 88,52 78,92 88,132 58,120 44,92"
                fill={`url(#${hullId})`}
                stroke={rimColor}
                strokeWidth="1.5"
                transform={`translate(${-shardSpread}, ${isDefeated && !trophy ? 6 : 0})`}
                opacity={isDefeated && !trophy ? 0.4 : 0.94}
              />
              <polygon
                points="116,44 176,92 116,140 132,92"
                fill={`url(#${hullId})`}
                stroke={coreColor}
                strokeWidth="1.7"
                transform={`translate(${shardSpread}, ${isDefeated && !trophy ? -5 : 0})`}
                opacity={isDefeated && !trophy ? 0.45 : 0.98}
              />
              <polygon
                points="106,36 144,92 106,148 76,92"
                fill={`url(#${hullId})`}
                stroke="rgba(255,255,255,0.36)"
                strokeWidth="1.6"
                opacity={isDefeated && !trophy ? 0.35 : 1}
              />
              {(!isDefeated || trophy) && (
                <g stroke={coreColor} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" fill="none">
                  <polyline points="92,78 106,92 92,106" opacity="0.6" />
                  <polyline points="106,74 124,92 106,110" />
                </g>
              )}
              <polygon points="108,78 122,92 108,106 94,92" fill={`url(#${coreId})`} />
            </g>
          )}

          {v === 1 && (
            /* Variant 1: Rebound (mirrored leftward blade sentinel) */
            <g>
              <path
                d="M168 138 A66 66 0 0 1 52 138"
                fill="none"
                stroke={rimColor}
                strokeWidth="1.5"
                strokeDasharray="6 6"
                opacity={isDefeated && !trophy ? 0.28 : 0.7}
              />
              <polygon
                points="162,64 132,52 142,92 132,132 162,120 176,92"
                fill={`url(#${hullId})`}
                stroke={rimColor}
                strokeWidth="1.5"
                transform={`translate(${shardSpread}, ${isDefeated && !trophy ? 6 : 0})`}
                opacity={isDefeated && !trophy ? 0.4 : 0.94}
              />
              <polygon
                points="104,44 44,92 104,140 88,92"
                fill={`url(#${hullId})`}
                stroke={coreColor}
                strokeWidth="1.7"
                transform={`translate(${-shardSpread}, ${isDefeated && !trophy ? -5 : 0})`}
                opacity={isDefeated && !trophy ? 0.45 : 0.98}
              />
              <polygon
                points="114,36 144,92 114,148 76,92"
                fill={`url(#${hullId})`}
                stroke="rgba(255,255,255,0.36)"
                strokeWidth="1.6"
                opacity={isDefeated && !trophy ? 0.35 : 1}
              />
              {(!isDefeated || trophy) && (
                <g stroke={coreColor} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" fill="none">
                  <polyline points="128,78 114,92 128,106" opacity="0.6" />
                  <polyline points="114,74 96,92 114,110" />
                </g>
              )}
              <polygon points="112,78 126,92 112,106 98,92" fill={`url(#${coreId})`} />
            </g>
          )}

          {v === 2 && (
            /* Variant 2: Steady Eye (calibrated concentric reticle construct) */
            <g>
              <g className={cn(animate && !isDefeated && "boss-orbit-cw")}>
                <circle
                  cx="110"
                  cy="92"
                  r="60"
                  fill="none"
                  stroke={rimColor}
                  strokeWidth="1.5"
                  strokeDasharray="16 10 4 10"
                  opacity={isDefeated && !trophy ? 0.28 : 0.76}
                />
                <line x1="110" y1="24" x2="110" y2="36" stroke={coreColor} strokeWidth="2.2" strokeLinecap="round" />
                <line x1="110" y1="148" x2="110" y2="160" stroke={coreColor} strokeWidth="2.2" strokeLinecap="round" />
                <line x1="42" y1="92" x2="54" y2="92" stroke={coreColor} strokeWidth="2.2" strokeLinecap="round" />
                <line x1="166" y1="92" x2="178" y2="92" stroke={coreColor} strokeWidth="2.2" strokeLinecap="round" />
              </g>
              <g className={cn(animate && !isDefeated && "boss-orbit-ccw")}>
                <polygon
                  points="110,42 124,62 96,62"
                  fill={`url(#${hullId})`}
                  stroke={rimColor}
                  strokeWidth="1.4"
                  transform={`translate(0, ${-shardSpread})`}
                  opacity={isDefeated && !trophy ? 0.38 : 0.96}
                />
                <polygon
                  points="110,142 124,122 96,122"
                  fill={`url(#${hullId})`}
                  stroke={rimColor}
                  strokeWidth="1.4"
                  transform={`translate(0, ${shardSpread})`}
                  opacity={isDefeated && !trophy ? 0.38 : 0.96}
                />
                <polygon
                  points="60,92 80,78 80,106"
                  fill={`url(#${hullId})`}
                  stroke={rimColor}
                  strokeWidth="1.4"
                  transform={`translate(${-shardSpread}, 0)`}
                  opacity={isDefeated && !trophy ? 0.38 : 0.96}
                />
                <polygon
                  points="160,92 140,78 140,106"
                  fill={`url(#${hullId})`}
                  stroke={rimColor}
                  strokeWidth="1.4"
                  transform={`translate(${shardSpread}, 0)`}
                  opacity={isDefeated && !trophy ? 0.38 : 0.96}
                />
              </g>
              <circle
                cx="110"
                cy="92"
                r="26"
                fill="rgba(6, 10, 22, 0.72)"
                stroke={coreColor}
                strokeWidth="1.9"
                opacity={isDefeated && !trophy ? 0.5 : 1}
              />
              <circle cx="110" cy="92" r={isDefeated && !trophy ? 11 : 13} fill={`url(#${coreId})`} />
              <circle cx="110" cy="92" r="4.5" fill="#040711" opacity={isDefeated && !trophy ? 0.2 : 0.85} />
              <circle cx="114" cy="88" r="2.1" fill="#ffffff" opacity="0.9" />
            </g>
          )}

          {v === 3 && (
            /* Variant 3: Monolith (faceted obelisk + 7 orbital cadence beads) */
            <g>
              <g className={cn(animate && !isDefeated && "boss-orbit-cw")}>
                <circle
                  cx="110"
                  cy="92"
                  r="60"
                  fill="none"
                  stroke={rimColor}
                  strokeWidth="1.3"
                  strokeDasharray="4 8"
                  opacity={isDefeated && !trophy ? 0.28 : 0.62}
                />
                {Array.from({ length: 7 }).map((_, i) => {
                  const angle = (i / 7) * Math.PI * 2 - Math.PI / 2;
                  return (
                    <circle
                      key={i}
                      cx={110 + Math.cos(angle) * 60}
                      cy={92 + Math.sin(angle) * 60}
                      r={i % 2 === 0 ? 3.4 : 2.4}
                      fill={coreColor}
                      opacity={isDefeated && !trophy ? 0.42 : 0.88}
                    />
                  );
                })}
              </g>
              <polygon
                points="62,74 72,92 62,110 54,92"
                fill={`url(#${hullId})`}
                stroke={rimColor}
                strokeWidth="1.4"
                transform={`translate(${-shardSpread}, ${isDefeated && !trophy ? 8 : 0})`}
                opacity={isDefeated && !trophy ? 0.38 : 0.92}
              />
              <polygon
                points="158,74 166,92 158,110 148,92"
                fill={`url(#${hullId})`}
                stroke={rimColor}
                strokeWidth="1.4"
                transform={`translate(${shardSpread}, ${isDefeated && !trophy ? -8 : 0})`}
                opacity={isDefeated && !trophy ? 0.38 : 0.92}
              />
              <polygon
                points="110,28 138,64 132,128 110,152 88,128 82,64"
                fill={`url(#${hullId})`}
                stroke="rgba(255,255,255,0.36)"
                strokeWidth="1.6"
                opacity={isDefeated && !trophy ? 0.38 : 1}
              />
              <line x1="110" y1="28" x2="110" y2="152" stroke="rgba(255,255,255,0.18)" strokeWidth="1" />
              <polygon points="110,58 122,92 110,124 98,92" fill={`url(#${coreId})`} />
            </g>
          )}

          {v === 4 && (
            /* Variant 4: Twin Prism (crowned symmetrical dual-diamond construct) */
            <g>
              <polygon
                points="110,26 164,92 110,158 56,92"
                fill="none"
                stroke={rimColor}
                strokeWidth="1.3"
                strokeDasharray="10 6"
                opacity={isDefeated && !trophy ? 0.28 : 0.68}
              />
              <polygon
                points="110,36 126,64 110,80 94,64"
                fill={`url(#${hullId})`}
                stroke={coreColor}
                strokeWidth="1.5"
                transform={`translate(0, ${-shardSpread})`}
                opacity={isDefeated && !trophy ? 0.42 : 0.96}
              />
              <polygon
                points="110,148 126,120 110,104 94,120"
                fill={`url(#${hullId})`}
                stroke={coreColor}
                strokeWidth="1.5"
                transform={`translate(0, ${shardSpread})`}
                opacity={isDefeated && !trophy ? 0.42 : 0.96}
              />
              <polygon
                points="52,92 94,68 102,92 94,116"
                fill={`url(#${hullId})`}
                stroke="rgba(255,255,255,0.36)"
                strokeWidth="1.5"
                transform={`translate(${-shardSpread}, 0)`}
                opacity={isDefeated && !trophy ? 0.38 : 0.96}
              />
              <polygon
                points="168,92 126,68 118,92 126,116"
                fill={`url(#${hullId})`}
                stroke="rgba(255,255,255,0.36)"
                strokeWidth="1.5"
                transform={`translate(${shardSpread}, 0)`}
                opacity={isDefeated && !trophy ? 0.38 : 0.96}
              />
              <polygon points="110,74 126,92 110,110 94,92" fill={`url(#${coreId})`} />
            </g>
          )}

          {v === 5 && (
            /* Variant 5: Hexa Aegis (six-faceted radial crystalline bastion) */
            <g>
              <g className={cn(animate && !isDefeated && "boss-orbit-ccw")}>
                <polygon
                  points="110,30 164,61 164,123 110,154 56,123 56,61"
                  fill="none"
                  stroke={rimColor}
                  strokeWidth="1.4"
                  strokeDasharray="12 6"
                  opacity={isDefeated && !trophy ? 0.3 : 0.72}
                />
              </g>
              <polygon
                points="110,42 152,66 152,118 110,142 68,118 68,66"
                fill={`url(#${hullId})`}
                stroke="rgba(255,255,255,0.36)"
                strokeWidth="1.6"
                opacity={isDefeated && !trophy ? 0.36 : 0.96}
              />
              <polygon
                points="110,54 142,110 78,110"
                fill="none"
                stroke={coreColor}
                strokeWidth="1.6"
                transform={`translate(0, ${-shardSpread * 0.6})`}
                opacity={isDefeated && !trophy ? 0.45 : 0.85}
              />
              <polygon
                points="110,130 142,74 78,74"
                fill="none"
                stroke={rimColor}
                strokeWidth="1.6"
                transform={`translate(0, ${shardSpread * 0.6})`}
                opacity={isDefeated && !trophy ? 0.45 : 0.85}
              />
              <polygon
                points="110,74 126,83 126,101 110,110 94,101 94,83"
                fill={`url(#${coreId})`}
              />
            </g>
          )}

          {/* Visible Damage Cracks (wounded + critical, not in trophy mode) */}
          {!trophy && isWounded && !isDefeated && (
            <g
              stroke={isCritical ? "var(--amber)" : "rgba(255,255,255,0.78)"}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            >
              <polyline
                points="94,68 103,80 98,93 108,104"
                strokeWidth={isCritical ? 2.2 : 1.5}
                opacity={isCritical ? 0.95 : 0.72}
              />
              <polyline
                points="126,70 118,84 125,95"
                strokeWidth={isCritical ? 2 : 1.3}
                opacity={isCritical ? 0.9 : 0.62}
              />
              {isCritical && (
                <>
                  <polyline points="86,108 101,102 112,118 122,112" stroke="var(--red)" strokeWidth="1.9" opacity="0.92" />
                  <circle cx="80" cy="60" r="2.3" fill="var(--amber)" />
                  <circle cx="146" cy="118" r="2.1" fill="var(--red)" />
                  <circle cx="142" cy="58" r="1.8" fill="var(--amber)" />
                </>
              )}
            </g>
          )}

          {/* Defeated Victory Halo (stage only) */}
          {!trophy && isDefeated && (
            <g>
              <circle
                cx="110"
                cy="92"
                r="38"
                fill="none"
                stroke="var(--emerald)"
                strokeWidth="1.8"
                strokeDasharray="4 6"
                opacity="0.75"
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
