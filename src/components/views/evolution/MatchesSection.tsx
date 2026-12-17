import { useState } from "react";
import { Crosshair } from "@phosphor-icons/react";
import { Tooltip } from "@/components/ui";
import { useMatches, type MatchesValue } from "@/hooks/useMatches";
import type { MatchSkill, MatchView } from "@/lib/loop";
import { useI18n, type Key, type Lang } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const pct = (v: number) => `${Math.round(v * 100)}%`;

function matchDate(ms: number, lang: Lang): string {
  return new Date(ms).toLocaleString(lang === "pt" ? "pt-BR" : "en-US", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "Which one is you?": ten buttons with agent and score, asked once per account. */
function PlayerPicker({ match, onPick }: { match: MatchView; onPick: (index: number) => Promise<void> }) {
  const { t, lang } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pick = async (index: number) => {
    setBusy(true);
    setFailed(false);
    try {
      await onPick(index);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rounded-control liquid-well p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-text-main">
          {t("evo.match.who", { map: match.map, date: matchDate(match.playedAtMs, lang) })}
        </h3>
        <p className="text-xs text-text-secondary mt-0.5">{t("evo.match.whoHint")}</p>
      </div>
      {[0, 1].map((team) => (
        <div key={team} className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          {match.players.map((p, index) =>
            p.team === team ? (
              <button
                key={index}
                type="button"
                disabled={busy}
                onClick={() => void pick(index)}
                className="press flex items-baseline justify-between gap-2 min-w-0 px-3 py-2 rounded-control border border-edge bg-white/[0.04] text-left hover:border-score hover:bg-score-soft focus-visible:outline-2 focus-visible:outline-score disabled:opacity-50 cursor-pointer"
              >
                <span className="truncate text-sm font-semibold text-text-main">{p.agent}</span>
                <span className="shrink-0 font-mono tabular text-xs text-text-secondary">
                  {p.kills}/{p.deaths}
                </span>
              </button>
            ) : null,
          )}
        </div>
      ))}
      {failed && (
        <p role="alert" className="text-xs text-amber">
          {t("evo.match.whoError")}
        </p>
      )}
    </div>
  );
}

/** Own rate as a bar, the lobby as a mark on the same 0-100% track. */
function SkillBar({ row, weakest }: { row: MatchesValue["focus"]["rows"][number]; weakest: boolean }) {
  const { t } = useI18n();
  const ready = row.me !== null && row.lobby !== null && row.verdict !== "collecting";
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium text-text-main">{t(`evo.match.skill.${row.skill}` as Key)}</span>
        <span className="font-mono tabular text-xs text-text-secondary">
          {ready ? (
            <>
              <span className={cn("text-[16px] font-bold", weakest ? "text-amber" : "text-text-main")}>
                {pct(row.me!)}
              </span>{" "}
              {t("evo.match.lobby", { pct: pct(row.lobby!) })}
            </>
          ) : (
            t("evo.match.collecting")
          )}
        </span>
      </div>
      <div className="relative h-2 rounded-full bg-white/[0.08]">
        {ready && (
          <>
            <div
              className={cn("h-full rounded-full", weakest ? "bg-amber" : "bg-score")}
              style={{ width: pct(row.me!) }}
            />
            <div
              aria-hidden="true"
              className="absolute -top-1 h-4 w-0.5 -translate-x-1/2 rounded-full bg-text-main"
              style={{ left: pct(row.lobby!) }}
            />
          </>
        )}
      </div>
    </div>
  );
}

const CHART_MAX = 0.6;

export function MatchesSection() {
  const { t, lang } = useI18n();
  const { focus, choosePlayer } = useMatches();
  const pending = focus.pending[0];
  const first = focus.rows.find((r) => r.skill === "first");
  const bars = focus.history.slice(-20);
  // One answer resolves every match of that account, so undo them all.
  const askAgain = async () => {
    for (const h of focus.history) await choosePlayer(h.id, null).catch(() => {});
  };
  const advice = (skill: MatchSkill) => t(`evo.match.advice.${skill}` as Key);

  return (
    <section
      aria-label={t("evo.match.title")}
      className="liquid-surface liquid-interactive p-5 flex flex-col gap-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <Crosshair size={16} weight="duotone" className="text-score" />
          <h2 className="text-sm font-semibold text-text-main">{t("evo.match.title")}</h2>
        </div>
        {focus.matches > 0 && (
          <span className="font-mono tabular text-xs font-semibold text-text-secondary">
            {focus.matches === 1 ? t("evo.match.countOne") : t("evo.match.count", { n: focus.matches })}
          </span>
        )}
      </div>

      {pending && (
        <PlayerPicker key={pending.id} match={pending} onPick={(index) => choosePlayer(pending.id, index)} />
      )}

      {focus.matches === 0 && !pending && (
        <p className="text-sm text-text-secondary">{t("evo.match.empty")}</p>
      )}

      {focus.matches > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-x-8 gap-y-5">
          <div className="lg:col-span-7 space-y-4">
            <div>
              <p className="text-lg font-semibold text-text-main leading-snug">
                {t(focus.weakest ? (`evo.match.weak.${focus.weakest}` as Key) : "evo.match.weak.none")}
              </p>
              {focus.weakest && (
                <p className="text-sm text-text-secondary mt-1 max-w-[58ch]">
                  {focus.weakest === "first" && focus.lateFix && focus.lateFix.me > focus.lateFix.lobby
                    ? t("evo.match.lateFix", { me: pct(focus.lateFix.me), lobby: pct(focus.lateFix.lobby) })
                    : null}{" "}
                  {advice(focus.weakest)}
                </p>
              )}
            </div>
            {focus.rows.map((row) => (
              <SkillBar key={row.skill} row={row} weakest={row.skill === focus.weakest} />
            ))}
          </div>

          <div className="lg:col-span-5 flex flex-col gap-2 min-w-0">
            <span className="text-xs font-semibold text-text-secondary">{t("evo.match.history")}</span>
            <div className="relative flex-1 min-h-[120px] rounded-control liquid-well px-3 pt-3">
              {first && first.lobby !== null && (
                <div
                  aria-hidden="true"
                  className="absolute inset-x-3 z-10 border-t-2 border-dashed border-text-main opacity-60"
                  style={{ bottom: `${Math.min(1, first.lobby / CHART_MAX) * 88}%` }}
                />
              )}
              <div className="flex h-full items-end gap-1.5">
                {bars.map((h) => {
                  const label = t("evo.match.bar", {
                    map: h.map,
                    agent: h.agent,
                    date: matchDate(h.playedAtMs, lang),
                    pct: h.rate === null ? "—" : pct(h.rate),
                  });
                  return (
                    <Tooltip key={h.id} side="top" sideOffset={5} content={label}>
                      <div role="img" aria-label={label} className="flex-1 max-w-12 self-stretch flex items-end">
                        <span
                          className="block w-full rounded-t bg-score/80 hover:bg-score"
                          style={{ height: `${Math.max(3, Math.min(1, (h.rate ?? 0) / CHART_MAX) * 88)}%` }}
                        />
                      </div>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-[11px] text-text-secondary">
              <span>{t("evo.match.historyHint")}</span>
              <button
                type="button"
                onClick={() => void askAgain()}
                className="press underline underline-offset-4 hover:text-text-main cursor-pointer"
              >
                {t("evo.match.askAgain")}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
