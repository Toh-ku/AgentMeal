import { useCallback, useEffect, useState } from "react";

/**
 * 主题偏好（ADR 0050）：跟随系统 / 浅色 / 深色。
 * 仅存于浏览器 localStorage，不进入服务端画像，不涉及敏感数据。
 */
export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "agentmeal.theme";

const THEME_COLORS = { light: "#ffffff", dark: "#212121" } as const;
const THEME_EVENT = "agentmeal-theme-change";

export function readThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // localStorage 不可用（隐私模式等）时安全降级为跟随系统。
  }
  return "system";
}

function systemPrefersDark(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

export function resolveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref === "system") return systemPrefersDark() ? "dark" : "light";
  return pref;
}

export function applyTheme(pref: ThemePreference): void {
  const resolved = resolveTheme(pref);
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.style.colorScheme = resolved;
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="theme-color"]',
  );
  if (meta) meta.content = THEME_COLORS[resolved];
}

export function useThemePreference(): [
  ThemePreference,
  (next: ThemePreference) => void,
] {
  const [pref, setPref] = useState<ThemePreference>(() =>
    readThemePreference(),
  );

  useEffect(() => {
    applyTheme(pref);
    const onThemeEvent = () => setPref(readThemePreference());
    window.addEventListener(THEME_EVENT, onThemeEvent);
    window.addEventListener("storage", onThemeEvent);
    const mql =
      pref === "system" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onMediaChange = () => applyTheme("system");
    mql?.addEventListener("change", onMediaChange);
    return () => {
      window.removeEventListener(THEME_EVENT, onThemeEvent);
      window.removeEventListener("storage", onThemeEvent);
      mql?.removeEventListener("change", onMediaChange);
    };
  }, [pref]);

  const update = useCallback((next: ThemePreference) => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // 写入失败时仅本次会话生效。
    }
    applyTheme(next);
    setPref(next);
    window.dispatchEvent(new Event(THEME_EVENT));
  }, []);

  return [pref, update];
}
