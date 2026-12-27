import { afterEach, describe, expect, it, vi } from "vitest";
import {
  THEME_STORAGE_KEY,
  applyTheme,
  readThemePreference,
  resolveTheme,
} from "../src/lib/theme.js";

function createFakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

describe("theme preference helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults to system when storage is empty or invalid", () => {
    vi.stubGlobal("window", {
      localStorage: createFakeStorage(),
    });
    expect(readThemePreference()).toBe("system");

    vi.stubGlobal("window", {
      localStorage: createFakeStorage({ [THEME_STORAGE_KEY]: "neon" }),
    });
    expect(readThemePreference()).toBe("system");
  });

  it("reads valid stored preference and fails safe when storage throws", () => {
    vi.stubGlobal("window", {
      localStorage: createFakeStorage({ [THEME_STORAGE_KEY]: "dark" }),
    });
    expect(readThemePreference()).toBe("dark");

    vi.stubGlobal("window", {
      localStorage: {
        getItem() {
          throw new Error("SecurityError");
        },
      },
    });
    expect(readThemePreference()).toBe("system");
  });

  it("resolves system preference from matchMedia", () => {
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
    });
    expect(resolveTheme("system")).toBe("dark");
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");

    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
    });
    expect(resolveTheme("system")).toBe("light");
  });

  it("toggles dark class, colorScheme, and theme-color meta tag", () => {
    const classSet = new Set<string>();
    const meta = { content: "#ffffff" };
    const root = {
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (force) classSet.add(cls);
          else classSet.delete(cls);
        },
      },
      style: { colorScheme: "light" },
    };
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal("document", {
      documentElement: root,
      querySelector: () => meta,
    });

    applyTheme("dark");
    expect(classSet.has("dark")).toBe(true);
    expect(root.style.colorScheme).toBe("dark");
    expect(meta.content).toBe("#212121");

    applyTheme("light");
    expect(classSet.has("dark")).toBe(false);
    expect(root.style.colorScheme).toBe("light");
    expect(meta.content).toBe("#ffffff");
  });
});
