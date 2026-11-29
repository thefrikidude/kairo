import React from "react";
import { createRoot } from "react-dom/client";
import { DesktopApp } from "./ui.js";
import { ErrorBoundary } from "./error-boundary.js";
import "./tailwind.css";

// Lets styles clear the macOS traffic lights, which sit over the top bar.
if (/Mac/.test(navigator.platform)) document.documentElement.classList.add("mac-inset");

// Focus rings show only while the keyboard is in use (see tailwind.css), so a click never leaves
// one behind. Keys that only hold a modifier do not count.
document.documentElement.dataset.input = "pointer";
const input = (value: "keyboard" | "pointer") => {
  if (document.documentElement.dataset.input !== value)
    document.documentElement.dataset.input = value;
};
document.addEventListener(
  "keydown",
  (event) => {
    if (!["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) input("keyboard");
  },
  true,
);
document.addEventListener("pointerdown", () => input("pointer"), true);

// Electron places drag regions wrongly while the page is zoomed, which would swallow clicks on the
// top bar's buttons, so the top bar stops being a CSS drag area then. The main process moves the
// window instead, from the cursor's screen position, so dragging still works at any zoom.
let zoomed = false;
window.kairo.onZoom(({ percent }) => {
  zoomed = percent !== 100;
  document.documentElement.classList.toggle("page-zoomed", zoomed);
});
const NOT_A_HANDLE =
  "button, input, textarea, select, a, [role=tab], [role=menu], .workspace-heading, .window-controls";
document.addEventListener(
  "pointerdown",
  (event) => {
    const target = event.target as Element | null;
    if (!zoomed || event.button !== 0 || !target?.closest(".topbar, .sidebar-header")) return;
    if (target.closest(NOT_A_HANDLE)) return;
    event.preventDefault();
    target.setPointerCapture?.(event.pointerId);
    void window.kairo.dragWindow(true);
    const stop = () => {
      void window.kairo.dragWindow(false);
      removeEventListener("pointerup", stop);
      removeEventListener("pointercancel", stop);
      removeEventListener("blur", stop);
      removeEventListener("pointermove", check);
    };
    // A mouse-up that never arrives must not leave the window following the cursor.
    const check = (move: PointerEvent) => {
      if (move.buttons === 0) stop();
    };
    addEventListener("pointerup", stop);
    addEventListener("pointercancel", stop);
    addEventListener("blur", stop);
    addEventListener("pointermove", check);
  },
  true,
);

// With no drag area there is no native double-click either, so the main process is asked for it.
document.addEventListener("dblclick", (event) => {
  const target = event.target as Element | null;
  if (!zoomed || !document.documentElement.classList.contains("mac-inset")) return;
  if (!target?.closest(".topbar, .sidebar-header") || target.closest(NOT_A_HANDLE)) return;
  void window.kairo.titleBarDoubleClick();
});

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <DesktopApp />
    </ErrorBoundary>
  </React.StrictMode>,
);
