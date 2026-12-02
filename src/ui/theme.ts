export type ThemeMode = "light" | "dark";

const STORAGE_KEY = "ef-theme";
const listeners = new Set<() => void>();

let mediaQuery: MediaQueryList | null = null;
let mediaBound = false;

function getMediaQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  if (!mediaQuery) mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  return mediaQuery;
}

function notify() {
  for (const listener of listeners) listener();
}

function ensureMediaListener() {
  if (mediaBound) return;
  const mq = getMediaQuery();
  if (!mq) return;
  mediaBound = true;
  mq.addEventListener("change", () => {
    if (!document.documentElement.dataset.theme) {
      syncThemeClass();
      notify();
    }
  });
}

export function getEffectiveTheme(): ThemeMode {
  if (typeof document === "undefined") return "light";
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "dark" || explicit === "light") return explicit;
  return getMediaQuery()?.matches ? "dark" : "light";
}

export function syncThemeClass() {
  if (typeof document === "undefined") return;
  const dark = getEffectiveTheme() === "dark";
  document.documentElement.classList.toggle("dark", dark);
}

export function applyTheme(next: ThemeMode, origin?: { x: number; y: number }) {
  if (typeof document === "undefined") return;
  const commit = () => {
    document.documentElement.dataset.theme = next;
    syncThemeClass();
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
    notify();
  };

  const reduceMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const startViewTransition = (
    document as Document & {
      startViewTransition?: (cb: () => void) => { ready: Promise<void> };
    }
  ).startViewTransition;

  if (!reduceMotion && origin && typeof startViewTransition === "function") {
    const x = origin.x;
    const y = origin.y;
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    const duration = Math.min(540, Math.max(240, Math.round(radius / 3)));
    const transition = startViewTransition.call(document, commit);
    void transition.ready.then(() => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${radius}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration,
          easing: "cubic-bezier(0.7, 0, 0.2, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    }).catch(() => {});
    return;
  }

  commit();
}

export function toggleTheme(origin?: { x: number; y: number }) {
  const next: ThemeMode = getEffectiveTheme() === "dark" ? "light" : "dark";
  applyTheme(next, origin);
  return next;
}

export function subscribeTheme(listener: () => void) {
  ensureMediaListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
