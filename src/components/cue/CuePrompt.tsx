import { useCallback, useEffect, useRef, useState } from "react";
import { Play, Target, WarningCircle } from "@phosphor-icons/react";
import {
  answerCue,
  getLoopFixture,
  getLoopSettings,
  getLoopStatus,
  onLoopStatus,
  type CueAction,
  type CuePromptState,
} from "@/lib/loop-bridge";
import { applyTheme, getStoredTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const AUTO_DISMISS_SEC = 45;
const RING_RADIUS = 13;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type CueLang = "pt" | "en";

function readStoredLang(): CueLang {
  try {
    const saved = localStorage.getItem("att-lang");
    if (saved === "pt" || saved === "en") return saved;
  } catch {
    // ignore
  }
  if (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("pt")) {
    return "pt";
  }
  return "en";
}

function getCopy(prompt: CuePromptState, targetMinutes: number, lang: CueLang) {
  if (prompt.kind === "play") {
    return lang === "pt"
      ? {
          title: "Aquecido. Abrir o VALORANT?",
          sub: "Fecha o AimPro com segurança antes de abrir o jogo.",
          primary: "Abrir",
          secondary: "Continuar treinando",
          primaryAction: "play" as CueAction,
          secondaryAction: "later" as CueAction,
          accent: "emerald" as const,
        }
      : {
          title: "Warmed up. Open VALORANT?",
          sub: "Closes AimPro cleanly before starting the game.",
          primary: "Open",
          secondary: "Keep training",
          primaryAction: "play" as CueAction,
          secondaryAction: "later" as CueAction,
          accent: "emerald" as const,
        };
  }

  if (prompt.source === "after") {
    return lang === "pt"
      ? {
          title: `Fechar o dia com ${targetMinutes} min?`,
          sub: "Um aquecimento curto já conta o dia.",
          primary: "Treinar",
          secondary: "Hoje não",
          primaryAction: "train" as CueAction,
          secondaryAction: "later" as CueAction,
          accent: "score" as const,
        }
      : {
          title: `Wrap up the day with ${targetMinutes} min?`,
          sub: "A short session counts the day.",
          primary: "Train",
          secondary: "Not today",
          primaryAction: "train" as CueAction,
          secondaryAction: "later" as CueAction,
          accent: "score" as const,
        };
  }

  // entry or riot
  return lang === "pt"
    ? {
        title: `Treinar ${targetMinutes} min antes?`,
        sub: "Abre o AimPro. Depois você vai direto pro VALORANT.",
        primary: `Treinar ${targetMinutes} min`,
        secondary: "Jogar direto",
        primaryAction: "train" as CueAction,
        secondaryAction: "play" as CueAction,
        accent: "score" as const,
      }
    : {
        title: `Train ${targetMinutes} min first?`,
        sub: "Opens AimPro. Then jump straight into VALORANT.",
        primary: `Train ${targetMinutes} min`,
        secondary: "Play now",
        primaryAction: "train" as CueAction,
        secondaryAction: "play" as CueAction,
        accent: "score" as const,
      };
}

/** Why nothing opened. The game codes never get here: the app closes the window. */
function getFailureText(code: string | undefined, lang: CueLang): string {
  const pt = lang === "pt";
  switch (code) {
    case "riot_still_open":
      return pt
        ? "O Riot Client não fechou. Fecha ele e clica em Treinar no Central Aim."
        : "The Riot Client did not close. Close it, then press Train in Central Aim.";
    case "aimpro_still_open":
      return pt
        ? "O AimPro não fechou. Fecha ele antes de abrir o VALORANT."
        : "AimPro did not close. Close it before opening VALORANT.";
    case "not_found":
      return pt
        ? "Não achei o programa. Abre ele uma vez e eu aprendo o caminho."
        : "Program not found. Open it once and I will learn where it is.";
    default:
      return pt ? "Não abriu. Tenta pelo Central Aim." : "It did not open. Try from Central Aim.";
  }
}

async function closeCueWindowSafely(): Promise<void> {
  if (typeof window === "undefined") return;
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const mod = await import("@tauri-apps/api/window");
      await mod.getCurrentWindow().close();
    } catch {
      // ignore if backend already closed window
    }
  }
}

export function CuePrompt() {
  const [lang] = useState<CueLang>(readStoredLang);
  const [targetMinutes, setTargetMinutes] = useState<number>(
    () => getLoopFixture()?.settings?.targetMinutes ?? 3,
  );
  // Null until the backend says which prompt this is: never flash the wrong question.
  const [prompt, setPrompt] = useState<CuePromptState | null>(
    () => getLoopFixture()?.status?.prompt ?? null,
  );
  const [remainingSec, setRemainingSec] = useState<number>(AUTO_DISMISS_SEC);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [failure, setFailure] = useState<string | null>(null);
  const answeredRef = useRef(false);
  const failedRef = useRef(false);

  // Apply stored theme immediately so the cue window matches the app's visual identity.
  useEffect(() => {
    applyTheme(getStoredTheme());
  }, []);

  // Load current targetMinutes and prompt state, and react to live updates.
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void Promise.all([getLoopSettings(), getLoopStatus()]).then(([s, st]) => {
      if (cancelled) return;
      setTargetMinutes(s.targetMinutes);
      if (st.prompt) setPrompt(st.prompt);
    });

    void onLoopStatus((st) => {
      if (cancelled) return;
      if (!st.prompt) return;
      setPrompt(st.prompt);
      if (answeredRef.current && failedRef.current) {
        // A new prompt reused the window that was still showing a failure.
        answeredRef.current = false;
        failedRef.current = false;
        setFailure(null);
        setSubmitting(false);
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const submit = useCallback(async (action: CueAction) => {
    if (answeredRef.current) return;
    answeredRef.current = true;
    setSubmitting(true);
    const res = await answerCue(action);
    if (res.ok) {
      void closeCueWindowSafely();
      return;
    }
    // The app closes this window by itself a few seconds later.
    failedRef.current = true;
    setFailure(getFailureText(res.code, lang));
  }, [lang]);

  // Countdown ring only. The backend closes the prompt at 45 s and then opens the
  // game when that is what was asked; answering from here would cancel that.
  useEffect(() => {
    if (failure) return;
    const isFixture = Boolean(getLoopFixture());
    if (isFixture) return; // keep steady during deterministic visual capture

    const startedAt = Date.now();
    const interval = window.setInterval(() => {
      const elapsed = (Date.now() - startedAt) / 1000;
      const left = Math.max(0, AUTO_DISMISS_SEC - elapsed);
      setRemainingSec(left);
      if (left <= 0) window.clearInterval(interval);
    }, 200);

    return () => window.clearInterval(interval);
  }, [failure]);

  const copy = getCopy(prompt ?? { kind: "train", source: "entry" }, targetMinutes, lang);

  // Optional keyboard support if the window receives focus after a click (never steals focus).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (failure || submitting || !prompt) return;
      if (e.key === "Enter") {
        e.preventDefault();
        void submit(copy.primaryAction);
      } else if (e.key === "Escape") {
        e.preventDefault();
        void submit("later");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [failure, submitting, prompt, copy.primaryAction, submit]);

  const ringProgress = Math.max(0, Math.min(1, remainingSec / AUTO_DISMISS_SEC));
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - ringProgress);
  const isEmerald = copy.accent === "emerald";

  if (!prompt) return <div className="w-full h-full" style={{ backgroundColor: "var(--base)" }} />;

  return (
    <div
      className="w-full h-full min-h-[200px] flex items-center justify-center p-2.5 select-none"
      style={{ backgroundColor: "var(--base)" }}
    >
      <div
        role="dialog"
        aria-label={copy.title}
        className={cn(
          "relative w-full max-w-[420px] h-[180px] rounded-[18px] liquid-float px-5 py-4 flex flex-col justify-between overflow-hidden",
          isEmerald ? "border-emerald-edge" : "border-glass-edge-strong",
        )}
      >
        {/* Top specular refraction line */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[2px]"
          style={{
            background: isEmerald
              ? "linear-gradient(90deg, transparent, rgb(var(--emerald-rgb) / 0.85), transparent)"
              : "linear-gradient(90deg, transparent, rgb(var(--score-rgb) / 0.8), transparent)",
          }}
        />

        {failure ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center gap-2.5 px-2">
            <div className="h-9 w-9 rounded-full bg-amber-soft border border-amber-edge flex items-center justify-center text-amber">
              <WarningCircle size={20} weight="fill" />
            </div>
            <p className="text-sm font-semibold text-text-main leading-snug">
              {failure}
            </p>
          </div>
        ) : (
          <>
            {/* Top row: Brand + Headline + 45s auto-dismiss ring */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <div
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full liquid-well",
                    isEmerald ? "text-emerald" : "text-score",
                  )}
                >
                  <Target size={16} weight="bold" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-[17px] font-semibold tracking-tight text-text-main leading-snug">
                    {copy.title}
                  </h1>
                  <p className="mt-1 text-xs text-text-secondary leading-snug">
                    {copy.sub}
                  </p>
                </div>
              </div>

              {/* 45 s auto-dismiss ring */}
              <div
                className="relative h-8 w-8 shrink-0 flex items-center justify-center"
                aria-label={`${Math.ceil(remainingSec)}s`}
              >
                <svg viewBox="0 0 32 32" className="h-8 w-8 -rotate-90">
                  <circle
                    cx="16"
                    cy="16"
                    r={RING_RADIUS}
                    fill="none"
                    stroke="rgba(255,255,255,0.12)"
                    strokeWidth="2.2"
                  />
                  <circle
                    cx="16"
                    cy="16"
                    r={RING_RADIUS}
                    fill="none"
                    stroke={isEmerald ? "var(--emerald)" : "var(--score)"}
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeDasharray={RING_CIRCUMFERENCE}
                    strokeDashoffset={strokeDashoffset}
                  />
                </svg>
                <span className="absolute font-mono tabular text-[10px] font-semibold text-text-secondary">
                  {Math.ceil(remainingSec)}
                </span>
              </div>
            </div>

            {/* Two clear buttons (no focus stealing required) */}
            <div className="flex items-center gap-2.5 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submit(copy.primaryAction)}
                className={cn(
                  "flex-1 inline-flex items-center justify-center gap-2 h-11 px-4 rounded-[12px] text-sm font-bold text-[#030712] cursor-pointer select-none transition-[transform,filter] duration-150 hover:brightness-105 active:scale-[0.98] disabled:opacity-60 focus-visible:outline-none",
                  isEmerald
                    ? "bg-emerald shadow-[inset_0_1px_1px_rgba(255,255,255,0.55),0_8px_22px_-6px_rgb(var(--emerald-rgb)/0.6)]"
                    : "bg-score shadow-[inset_0_1px_1px_rgba(255,255,255,0.55),0_8px_22px_-6px_rgb(var(--score-rgb)/0.6)]",
                )}
              >
                <Play size={14} weight="fill" />
                <span>{copy.primary}</span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void submit(copy.secondaryAction)}
                className="h-11 px-4 rounded-[12px] liquid-pill text-xs font-semibold text-text-main cursor-pointer select-none whitespace-nowrap disabled:opacity-60 focus-visible:outline-none"
              >
                {copy.secondary}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default CuePrompt;
