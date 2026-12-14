import { useEffect, useState } from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export interface WindowActivityOptions {
  /** Keep animations alive while unfocused if the window is visible on a second monitor in live mode. */
  isLive?: boolean;
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia(REDUCED_MOTION_QUERY).matches;
    }
    return false;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(REDUCED_MOTION_QUERY);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

export function useWindowActivityGuard(options?: WindowActivityOptions): {
  isWindowActive: boolean;
  reducedMotion: boolean;
  animationsActive: boolean;
} {
  const isLive = Boolean(options?.isLive);
  const reducedMotion = usePrefersReducedMotion();
  const [visible, setVisible] = useState<boolean>(() => {
    if (typeof document !== "undefined") {
      return document.visibilityState === "visible";
    }
    return true;
  });
  const [focused, setFocused] = useState<boolean>(() => {
    if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
      return document.hasFocus();
    }
    return true;
  });

  const isWindowActive = visible && (focused || isLive);
  const animationsActive = isWindowActive && !reducedMotion;

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const handleVisibilityChange = () => {
      setVisible(document.visibilityState === "visible");
    };

    const handleFocus = () => {
      setFocused(true);
      setVisible(document.visibilityState === "visible");
    };

    const handleBlur = () => {
      setFocused(false);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (isWindowActive) {
      document.documentElement.classList.remove("app-backgrounded");
    } else {
      document.documentElement.classList.add("app-backgrounded");
    }
    return () => {
      document.documentElement.classList.remove("app-backgrounded");
    };
  }, [isWindowActive]);

  return { isWindowActive, reducedMotion, animationsActive };
}
