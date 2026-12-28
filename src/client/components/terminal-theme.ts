import type { ITheme } from "@xterm/xterm";

export const TERMINAL_FONT_FAMILY = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace";

export const TERMINAL_THEME = {
  background: "#030712", foreground: "#d1d5db", cursor: "#d1d5db", selectionBackground: "#374151",
  black: "#1f2937", red: "#f87171", green: "#4ade80", yellow: "#facc15",
  blue: "#60a5fa", magenta: "#c084fc", cyan: "#22d3ee", white: "#d1d5db",
  brightBlack: "#6b7280", brightRed: "#fca5a5", brightGreen: "#86efac", brightYellow: "#fde68a",
  brightBlue: "#93c5fd", brightMagenta: "#d8b4fe", brightCyan: "#67e8f9", brightWhite: "#f9fafb",
} satisfies ITheme;
