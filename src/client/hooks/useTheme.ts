// eslint-disable-next-line no-restricted-imports -- useEffect: DOM class manipulation + localStorage persistence (external system sync)
import { useState, useEffect } from "react";

const THEME_DEFS = [
  { id: "light", label: "Light", description: "Clean and bright" },
  { id: "warm-light", label: "Warm Light", description: "Cream and sand tones" },
  { id: "cool-light", label: "Cool Light", description: "Blue-gray and indigo" },
  { id: "solarized-light", label: "Solarized Light", description: "Classic cream and yellow" },
  { id: "claude-light", label: "Claude Light", description: "Parchment and terracotta" },
  { id: "codex-light", label: "Codex Light", description: "Mint and terminal green" },
  { id: "opencode-light", label: "OpenCode Light", description: "Warm paper and amber" },
  { id: "grok-light", label: "Grok Light", description: "Cool paper and graphite" },
  { id: "antigravity-light", label: "Antigravity Light", description: "Paper and Google blue" },
  { id: "dark", label: "Dark", description: "Classic dark mode" },
  { id: "midnight", label: "Midnight", description: "Deep blue tones" },
  { id: "forest", label: "Forest", description: "Green and earthy" },
  { id: "rose", label: "Rosé", description: "Warm pink and mauve" },
  { id: "claude", label: "Claude Dark", description: "Terracotta and warmth" },
  { id: "codex", label: "Codex Dark", description: "Terminal green" },
  { id: "opencode", label: "OpenCode Dark", description: "Charcoal and amber" },
  { id: "grok", label: "Grok Dark", description: "Pure black and slate" },
  { id: "antigravity", label: "Antigravity Dark", description: "Deep space navy and blue" },
  { id: "solarized", label: "Solarized Dark", description: "Classic Solarized Dark" },
  { id: "high-contrast", label: "High Contrast", description: "Maximum readability" },
] as const;

export type Theme = (typeof THEME_DEFS)[number]["id"] | (string & {});

export interface ThemeOption {
  id: Theme;
  label: string;
  description: string;
}

export const THEME_OPTIONS: ThemeOption[] = [...THEME_DEFS];

const KNOWN_THEMES = THEME_DEFS.filter((t) => t.id !== "light").map((t) => t.id);

const STORAGE_KEY = "shipit-theme";

/**
 * Defaults used when the user has no saved preference, picked from THEME_DEFS
 * by the OS/browser color-scheme. Each must be an id present in the list above.
 */
const DEFAULT_LIGHT_THEME: Theme = "light";
const DEFAULT_DARK_THEME: Theme = "dark";

function getInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return stored;
  } catch {
    // localStorage unavailable
  }

  try {
    if (window.matchMedia("(prefers-color-scheme: dark)").matches) return DEFAULT_DARK_THEME;
  } catch {
    // matchMedia unavailable → fall through to the light default below
  }

  return DEFAULT_LIGHT_THEME;
}

function applyTheme(theme: Theme): void {
  const cl = document.documentElement.classList;

  for (const t of KNOWN_THEMES) cl.remove(t);

  if (theme !== "light") {
    cl.add(theme);
  }
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(getInitialTheme);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // localStorage unavailable
    }
  }, [theme]);

  return { theme, setTheme };
}
