import type { ITheme } from "@xterm/xterm";

/** The 16 ANSI colours, cursor and selection for each appearance. */
const dark = {
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#e5e5e5",
  cursor: "#b4cbff",
  selectionBackground: "#b4cbff40",
  // xterm's slider is a wide block, so it stays quieter than the app's thin scrollbars.
  scrollbarSliderBackground: "#ffffff1f",
  scrollbarSliderHoverBackground: "#ffffff38",
  scrollbarSliderActiveBackground: "#ffffff4d",
};
const light = {
  black: "#000000",
  red: "#cd3131",
  green: "#107c10",
  yellow: "#949800",
  blue: "#0451a5",
  magenta: "#bc05bc",
  cyan: "#0598bc",
  white: "#555555",
  brightBlack: "#666666",
  brightRed: "#cd3131",
  brightGreen: "#14ce14",
  brightYellow: "#b5ba00",
  brightBlue: "#0451a5",
  brightMagenta: "#bc05bc",
  brightCyan: "#0598bc",
  brightWhite: "#a5a5a5",
  cursor: "#26384e",
  selectionBackground: "#253f6333",
  scrollbarSliderBackground: "#18181b1f",
  scrollbarSliderHoverBackground: "#18181b38",
  scrollbarSliderActiveBackground: "#18181b4d",
};

/** The terminal blends into the surface it sits on, so it takes the app's own background. */
export function terminalTheme(element: Element): ITheme {
  const colors = getComputedStyle(element);
  const background = colors.getPropertyValue("--bg").trim() || "#000";
  const foreground = colors.getPropertyValue("--text").trim() || "#f5f5f5";
  const palette = document.documentElement.dataset.theme === "light" ? light : dark;
  return { ...palette, background, foreground, cursorAccent: background };
}
