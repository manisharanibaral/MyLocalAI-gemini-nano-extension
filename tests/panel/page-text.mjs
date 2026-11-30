// "Add page text" (sidebar/attachments/page-text.js) and the context editor (ui/context-editor.js,
// core/context-editor-state.js): the open tab's readable text is previewed and edited before it
// becomes context, and the pending context can be edited again from its card.
// Part of tests/structure-checks.mjs: runs the booted panel against the fake Ollama.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeOllama } from "./fake-models.mjs";

// page: what the page reader returns, or an Error to make executeScript fail (a protected page).
async function panelWithPage({ page, granted = true } = {}) {
  const ollama = fakeOllama();
  const scriptCalls = [];
  const chrome = {
    permissions: { contains: async () => false, request: async () => granted },
    tabs: { query: async () => [{ id: 42, windowId: 1, url: "https://example.com/post", title: "Post" }] },
    scripting: {
      executeScript: async (options) => {
        scriptCalls.push(options);
        if (page instanceof Error) throw page;
        return [{ result: page }];
      },
    },
  };
  const panel = bootPanel({ globals: { fetch: ollama.fetch, chrome } });
  await until(() => panel.evaluate("activeBackend") === "ollama", "the Ollama backend");
  return { ollama, panel, scriptCalls };
}

const article = (text, extra = {}) => ({ title: "How tides work", url: "https://example.com/post", text, totalChars: text.length, truncated: false, ...extra });
const noticeOf = (panel) => panel.element("#attach-note").textContent;
const dialog = (panel) => panel.element("#context-editor");

// ===================== MENU → READING → EDITOR → EDIT → SEND =====================
{
  const pageText = "# How tides work\n\nThe moon pulls the sea.\n\n## Ads\n\nBuy now!";
  const { ollama, panel, scriptCalls } = await panelWithPage({ page: article(pageText) });
  assert.equal(panel.evaluate("contextEditorState"), "closed");

  const adding = panel.evaluate("addPageTextFromMenu()");
  assert.equal(panel.evaluate("panelState"), "idle", "asking for site access comes first, before the read starts");
  await adding;
  assert.equal(scriptCalls.length, 1);
  assert.equal(scriptCalls[0].target.tabId, 42, "the active tab is read");
  assert.equal(scriptCalls[0].args[0], panel.evaluate("MAX_PAGE_TEXT_CHARS"));
  assert.equal(panel.evaluate("panelState"), "idle", "reading is over once the editor opens");
  assert.equal(panel.evaluate("contextEditorState"), "editing");
  assert.equal(dialog(panel).open, true, "the editor dialog is shown");
  assert.equal(panel.element("#context-editor-title").textContent, "Page · How tides work");
  assert.equal(panel.element("#context-editor-text").value, pageText, "the whole page text, editable");
  assert.match(panel.element("#context-editor-count").textContent, /^\d+ characters$/);
  assert.equal(panel.element("#btn-context-editor-save").textContent, "Add to message");
  assert.equal(panel.evaluate("currentContextText"), "", "nothing is context until the user adds it");

  // The user deletes the ad section, then adds the page.
  const edited = "# How tides work\n\nThe moon pulls the sea.";
  panel.element("#context-editor-text").value = edited;
  panel.element("#context-editor-text").fire("input");
  panel.element("#btn-context-editor-save").fire("click");
  assert.equal(panel.evaluate("contextEditorState"), "closed");
  assert.equal(dialog(panel).open, false);
  assert.equal(panel.element("#context-editor-text").value, "", "the page does not stay in the DOM");
  assert.equal(panel.evaluate("currentContextText"), edited, "the edited text is the context");
  assert.equal(panel.evaluate("currentContextSource"), "page");
  assert.match(panel.element("#context-text").textContent, /^Page · How tides work · "# How tides work/);

  await panel.evaluate('sendMessage("summarise")');
  await until(() => ollama.chatBodies.length === 1, "the request to Ollama");
  const prompt = ollama.chatBodies[0].messages.at(-1).content;
  assert.match(prompt, /Context \(from the web page "How tides work"\):\n"""\n# How tides work\n\nThe moon pulls the sea\.\n"""/);
  assert.doesNotMatch(prompt, /Buy now/, "the removed part never reaches the model");
  const saved = panel.evaluate("chatHistory[0]");
  assert.equal(saved.contextSource, "page");
  assert.equal(saved.contextFile, "How tides work");
  const bubble = panel.element("#messages").children.find((msg) => msg.className === "msg user").children[1];
  assert.equal(bubble.children[0].children[0].textContent, "Page · How tides work", "the chat labels it as a page");
  assert.equal(panel.evaluate("currentContextSource"), "selection", "sending clears the context back to its default");
}

// ===================== EDIT THE PENDING CONTEXT FROM ITS CARD; CANCEL CHANGES NOTHING =====================
{
  const { panel } = await panelWithPage();
  panel.evaluate('setContextFromSelection("selected words")');
  panel.element("#btn-edit-context").fire("click");
  assert.equal(panel.evaluate("contextEditorState"), "editing");
  assert.equal(panel.element("#context-editor-title").textContent, "Selected text");
  assert.equal(panel.element("#btn-context-editor-save").textContent, "Save");
  panel.element("#context-editor-text").value = "changed";
  panel.element("#btn-context-editor-cancel").fire("click");
  assert.equal(panel.evaluate("contextEditorState"), "closed");
  assert.equal(panel.evaluate("currentContextText"), "selected words", "Cancel keeps the old text");

  // Escape closes the native dialog, which fires "close": the state machine follows it.
  panel.element("#btn-edit-context").fire("click");
  dialog(panel).close();
  assert.equal(panel.evaluate("contextEditorState"), "closed", "Escape ends editing too");

  panel.element("#btn-edit-context").fire("click");
  panel.element("#context-editor-text").value = "better words";
  panel.element("#btn-context-editor-save").fire("click");
  assert.equal(panel.evaluate("currentContextText"), "better words");
  assert.equal(panel.evaluate("currentContextSource"), "selection", "editing keeps where the text came from");

  panel.element("#btn-edit-context").fire("click");
  panel.element("#context-editor-text").value = "   ";
  panel.element("#btn-context-editor-save").fire("click");
  assert.equal(panel.evaluate("currentContextText"), "", "saving empty text removes the context");
  assert.equal(panel.element("#context-card").classList.contains("hidden"), true);

  panel.element("#btn-edit-context").fire("click");
  assert.equal(panel.evaluate("contextEditorState"), "closed", "nothing to edit, so the editor stays closed");
}

// ===================== THE COUNT WARNS WHEN THE TEXT IS OVER THE LIMIT =====================
{
  const { panel } = await panelWithPage({ page: article("word ".repeat(3000), { truncated: true, totalChars: 250000 }) });
  await panel.evaluate("addPageTextFromMenu()");
  const count = panel.element("#context-editor-count");
  assert.match(count.textContent, /only the first 8,000 go to the model/);
  assert.match(count.textContent, /page cut at [\d,]+ of 250,000/, "the reader's own cut is mentioned");
  assert.equal(count.classList.contains("over-limit"), true);
  panel.element("#context-editor-text").value = "short";
  panel.element("#context-editor-text").fire("input");
  assert.equal(count.classList.contains("over-limit"), false, "trimming the text clears the warning");
  panel.element("#btn-context-editor-close").fire("click");
}

// ===================== FAILURES TELL THE USER AND LEAVE THE PANEL IDLE =====================
{
  const { panel, scriptCalls } = await panelWithPage({ page: article("x"), granted: false });
  await panel.evaluate("addPageTextFromMenu()");
  assert.equal(scriptCalls.length, 0, "without site access the page is not touched");
  assert.match(noticeOf(panel), /needs permission to see the page/);
  assert.equal(panel.evaluate("contextEditorState"), "closed");
}
{
  const { panel } = await panelWithPage({ page: new Error("Cannot access a chrome:// URL") });
  await panel.evaluate("addPageTextFromMenu()");
  assert.match(noticeOf(panel), /doesn't let extensions read this page/);
  assert.equal(panel.evaluate("panelState"), "idle", "a failed read still ends the reading state");
  assert.equal(panel.evaluate("contextEditorState"), "closed");
}
{
  const { panel } = await panelWithPage({ page: article("  \n ") });
  await panel.evaluate("addPageTextFromMenu()");
  assert.match(noticeOf(panel), /no text to read/);
  assert.equal(panel.evaluate("contextEditorState"), "closed");
}
{
  // While an answer streams, the page is not read (the editor would cover the Stop button).
  const { panel, scriptCalls } = await panelWithPage({ page: article("text") });
  panel.evaluate('setPanelState("generating")');
  await panel.evaluate("addPageTextFromMenu()");
  assert.equal(scriptCalls.length, 0);
  assert.match(noticeOf(panel), /Wait until the panel is idle/);
  panel.evaluate('setPanelState("idle")');
}

// ===================== THE EDITOR STATE MACHINE REFUSES ILLEGAL MOVES =====================
{
  const { panel } = await panelWithPage();
  assert.equal(panel.evaluate('setContextEditorState("closed")'), false, "closed → closed is not a move");
  assert.equal(panel.evaluate("contextEditorState"), "closed");
  assert.equal(panel.logs.error.filter((line) => line.includes("Context editor state cannot go")).length, 1, "and is logged");
  panel.logs.error.length = 0; // caused on purpose; keep the suite-wide state check clean
  panel.evaluate('openContextEditor({ text: "a" })');
  assert.equal(panel.evaluate('openContextEditor({ text: "b" })'), false, "a second open while editing is refused");
  panel.logs.error.length = 0;
  assert.equal(panel.element("#context-editor-text").value, "a", "and does not replace the text being edited");
  panel.evaluate("closeContextEditor()");
}

console.log("Page text checks passed");
