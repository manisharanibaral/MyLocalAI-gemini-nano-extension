// The context editor: a full-panel dialog to preview and edit text before the model gets it.
// Opened with a page's text by "Add page text" (attachments/page-text.js), or with the pending
// context by the card's Edit button. Its open/closed state is core/context-editor-state.js.
"use strict";

// Where the text being edited came from, while contextEditorState is "editing", else null:
// { name, source: "selection" | "file" | "page", note }. note is shown beside the count.
let contextEditorDraft = null;

// saveLabel: "Add to message" for new text, "Save" when changing the pending context.
function openContextEditor({ text, name = "", source = "selection", note = "", saveLabel = "Add to message" }) {
  if (!setContextEditorState("editing")) return false;
  contextEditorDraft = { name, source, note };
  contextEditorTitle.textContent = contextEditorTitleFor(source, name);
  btnContextEditorSave.textContent = saveLabel;
  contextEditorText.value = text;
  updateContextEditorCount();
  // A modal dialog gives Escape-to-close and keeps focus inside without extra code.
  if (!contextEditor.open) contextEditor.showModal();
  contextEditorText.focus();
  return true;
}

function contextEditorTitleFor(source, name) {
  if (source === "page") return `Page · ${name}`;
  if (source === "file") return `File · ${name}`;
  return "Selected text";
}

// The Edit button on the context card.
function editCurrentContext() {
  if (!currentContextText) return;
  openContextEditor({ text: currentContextText, name: currentContextFile, source: currentContextSource, saveLabel: "Save" });
}

// Empty text clears the context: deleting everything is how the user says "none of it".
function saveContextEditor() {
  if (!isEditingContext()) return;
  const { name, source } = contextEditorDraft;
  setContextText(contextEditorText.value, name, source);
  closeContextEditor();
  userInput.focus();
}

// Every way out ends in onContextEditorClosed: Save and Cancel call it here, Escape through
// the dialog's "close" event. It is safe to reach twice.
function closeContextEditor() {
  if (contextEditor.open) contextEditor.close();
  onContextEditorClosed();
}

function onContextEditorClosed() {
  if (!isEditingContext()) return;
  setContextEditorState("closed");
  contextEditorDraft = null;
  contextEditorText.value = ""; // a whole page should not stay in the DOM once closed
}

// Shows the length against MAX_CONTEXT_CHARS, so the user can trim the page to what fits
// instead of finding out later that the end was cut.
function contextEditorCountText(length, note) {
  const parts = [`${length.toLocaleString()} characters`];
  if (length > MAX_CONTEXT_CHARS) parts.push(`only the first ${MAX_CONTEXT_CHARS.toLocaleString()} go to the model`);
  if (note) parts.push(note);
  return parts.join(" · ");
}

function updateContextEditorCount() {
  const length = contextEditorText.value.trim().length;
  contextEditorCount.textContent = contextEditorCountText(length, contextEditorDraft?.note || "");
  contextEditorCount.classList.toggle("over-limit", length > MAX_CONTEXT_CHARS);
}

function setupContextEditor() {
  btnEditContext.addEventListener("click", editCurrentContext);
  btnContextEditorSave.addEventListener("click", saveContextEditor);
  btnContextEditorCancel.addEventListener("click", closeContextEditor);
  btnContextEditorClose.addEventListener("click", closeContextEditor);
  contextEditor.addEventListener("close", onContextEditorClosed);
  contextEditorText.addEventListener("input", updateContextEditorCount);
}
