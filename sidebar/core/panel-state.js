// What the prompt bar is busy with: one explicit state machine.
"use strict";

// ===================== PANEL STATE =====================
// The panel does at most one long thing at a time:
//
//   idle ──► capturing ──► idle          (a "Screenshot whole page" run)
//   idle ──► reading ──► idle            (an attached file's text is being read, e.g. a PDF)
//   idle ──► generating ──► idle         (an answer streams, then is saved)
//                │
//                └──► stopping ──► idle  (Stop was pressed; the streams are ending)
//
// The data for each state lives elsewhere: pageCapture holds the capture's AbortControllers,
// abortController the answer's. This file only says which state the panel is in, and
// refuses moves the diagram does not allow.
const PANEL_TRANSITIONS = {
  idle: ["capturing", "reading", "generating"],
  capturing: ["idle"],
  reading: ["idle"],
  generating: ["stopping", "idle"],
  stopping: ["idle"],
};

let panelState = "idle";

// Returns false (and logs) when the move is not in the diagram; the state is left unchanged,
// so a bug shows up in the console instead of corrupting what the panel thinks it is doing.
function setPanelState(next) {
  if (!PANEL_TRANSITIONS[panelState]?.includes(next)) {
    logError(`Panel state cannot go from "${panelState}" to "${next}"`);
    return false;
  }
  panelState = next;
  refreshDebugPanel(); // ui/debug-panel.js shows the state while it is on
  return true;
}

// An answer is streaming (or ending after Stop): sending, switching models and opening another
// chat must wait.
function isAnswering() {
  return panelState === "generating" || panelState === "stopping";
}

function isReadingFile() {
  return panelState === "reading";
}

function isCapturing() {
  return panelState === "capturing";
}
