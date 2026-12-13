import type { FlameTier } from "@/lib/game";
import { cn } from "@/lib/utils";

export interface FlameIconProps {
  tier: FlameTier;
  motionEnabled?: boolean;
  className?: string;
}

const TIER_SCALE: Record<FlameTier, number> = {
  ember: 0.78,
  small: 0.88,
  steady: 0.96,
  strong: 1.04,
  blazing: 1.12,
};

/**
 * Purely visual flame representing X/7 (no separate number).
 * At 0/7 ("ember"), stays a warm glowing ember — never extinguished or dead.
 */
export function FlameIcon({ tier, motionEnabled = true, className }: FlameIconProps) {
  const scale = TIER_SCALE[tier];
  const isEmber = tier === "ember";
  const isHigh = tier === "strong" || tier === "blazing";

  return (
    <div
      aria-hidden="true"
      className={cn("relative inline-flex items-center justify-center shrink-0", className)}
    >
      <svg
        viewBox="0 0 44 48"
        className={cn("h-10 w-10 overflow-visible", motionEnabled && "flame-alive")}
        style={{ transform: `scale(${scale})` }}
      >
        <defs>
          <radialGradient id={`flame-halo-${tier}`} cx="50%" cy="62%" r="50%">
            <stop
              offset="0%"
              stopColor={isEmber ? "#f59e0b" : isHigh ? "#fbbf24" : "#f97316"}
              stopOpacity={isEmber ? 0.34 : isHigh ? 0.45 : 0.36}
            />
            <stop offset="100%" stopColor="#f97316" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`flame-outer-${tier}`} x1="50%" y1="100%" x2="50%" y2="0%">
            <stop offset="0%" stopColor={isEmber ? "#c2410c" : "#ea580c"} />
            <stop offset="55%" stopColor={isEmber ? "#f59e0b" : "#f97316"} />
            <stop offset="100%" stopColor={isHigh ? "#fef08a" : "#fbbf24"} />
          </linearGradient>
          <linearGradient id={`flame-core-${tier}`} x1="50%" y1="100%" x2="50%" y2="0%">
            <stop offset="0%" stopColor="#fde68a" />
            <stop offset="100%" stopColor="#ffffff" />
          </linearGradient>
        </defs>

        {/* Soft ambient halo */}
        <circle cx="22" cy="29" r={isEmber ? 14 : isHigh ? 21 : 17} fill={`url(#flame-halo-${tier})`} />

        {isEmber ? (
          /* Warm living ember (never out) */
          <g>
            <ellipse cx="22" cy="36" rx="10" ry="3.2" fill="#f59e0b" fillOpacity="0.22" />
            <path
              d="M15.5 34.5C15.5 29.5 18.6 25.4 22 22.8C25.4 25.4 28.5 29.5 28.5 34.5C28.5 38.1 25.6 40.5 22 40.5C18.4 40.5 15.5 38.1 15.5 34.5Z"
              fill={`url(#flame-outer-${tier})`}
            />
            <circle cx="22" cy="34.5" r="3.4" fill="#fef3c7" fillOpacity="0.92" />
            <circle cx="26.5" cy="24.5" r="1.3" fill="#fbbf24" fillOpacity="0.75" />
            <circle cx="17.8" cy="21.5" r="1" fill="#fde68a" fillOpacity="0.65" />
          </g>
        ) : (
          /* Sculpted flame tongues scaled by tier */
          <g>
            {tier === "blazing" && (
              <>
                <path
                  d="M11 33C9.5 26 12.8 19.5 16.5 15.5C15.2 21 17 24.5 19.5 26.5"
                  fill="none"
                  stroke="#fbbf24"
                  strokeOpacity="0.45"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
                <path
                  d="M33 33C34.5 26 31.2 19.5 27.5 15.5C28.8 21 27 24.5 24.5 26.5"
                  fill="none"
                  stroke="#fbbf24"
                  strokeOpacity="0.45"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </>
            )}

            {/* Outer flame body */}
            <path
              d={
                tier === "small"
                  ? "M22 14C25.2 19.2 31 24.6 31 32.2C31 37.3 27 41 22 41C17 41 13 37.3 13 32.2C13 24.6 18.8 19.2 22 14Z"
                  : tier === "steady"
                    ? "M22 9.5C25.8 16.2 32.5 22.8 32.5 31.8C32.5 37.5 27.8 41.5 22 41.5C16.2 41.5 11.5 37.5 11.5 31.8C11.5 25.5 15.4 21.2 17.5 17.8C17.9 20.6 19.2 22.2 20.2 22.2C20.2 16.8 20.8 12.6 22 9.5Z"
                    : "M22 6C26.4 13.8 34 21.2 34 31.4C34 37.6 28.6 42 22 42C15.4 42 10 37.6 10 31.4C10 24.4 14.4 19.4 16.9 15.2C17.2 18.8 18.9 20.8 20.1 20.8C19.8 14.5 20.6 9.6 22 6Z"
              }
              fill={`url(#flame-outer-${tier})`}
            />

            {/* Luminous inner core */}
            <path
              d={
                tier === "small"
                  ? "M22 25.5C24.2 28.4 26.2 30.8 26.2 34C26.2 36.6 24.3 38.4 22 38.4C19.7 38.4 17.8 36.6 17.8 34C17.8 30.8 19.8 28.4 22 25.5Z"
                  : "M22 21.5C25 25.8 27.8 29.2 27.8 33.8C27.8 37.2 25.2 39.4 22 39.4C18.8 39.4 16.2 37.2 16.2 33.8C16.2 29.2 19 25.8 22 21.5Z"
              }
              fill={`url(#flame-core-${tier})`}
              fillOpacity="0.92"
            />

            {/* Rising sparks on strong/blazing */}
            {isHigh && (
              <>
                <circle cx="13.5" cy="14" r="1.4" fill="#fde68a" fillOpacity="0.85" />
                <circle cx="31.5" cy="12" r="1.2" fill="#fbbf24" fillOpacity="0.8" />
                {tier === "blazing" && (
                  <circle cx="22.5" cy="2.8" r="1.5" fill="#fef08a" fillOpacity="0.9" />
                )}
              </>
            )}
          </g>
        )}
      </svg>
    </div>
  );
}
