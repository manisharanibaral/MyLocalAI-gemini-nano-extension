// Whether the context editor (ui/context-editor.js) is open: one explicit state machine.
"use strict";

// ===================== CONTEXT EDITOR STATE =====================
//   closed ──► editing ──► closed     (Add / Save, Cancel, ✕ or Escape)
//
// Reading the page before the editor opens is panelState "reading" (core/panel-state.js), so
// the two machines never overlap: the editor only opens once the panel is idle again.
// The text being edited lives in the dialog; contextEditorDraft (ui/context-editor.js) holds
// where it came from while the state is "editing".
const CONTEXT_EDITOR_TRANSITIONS = {
  closed: ["editing"],
  editing: ["closed"],
};

let contextEditorState = "closed";

// Returns false (and logs) when the move is not in the diagram, leaving the state unchanged.
function setContextEditorState(next) {
  if (!CONTEXT_EDITOR_TRANSITIONS[contextEditorState]?.includes(next)) {
    logError(`Context editor state cannot go from "${contextEditorState}" to "${next}"`);
    return false;
  }
  contextEditorState = next;
  return true;
}

function isEditingContext() {
  return contextEditorState === "editing";
}
