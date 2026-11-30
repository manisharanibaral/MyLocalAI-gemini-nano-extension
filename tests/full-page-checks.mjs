// Checks for "Screenshot whole page" and for sending several images in one message.
// Unlike the static checks, these execute code: full-page-capture.js runs against a fake page and
// a fake chrome API, and selected sidebar/ functions run with stubbed surroundings.
// Nothing here renders a real page or talks to a real model.
import assert from "node:assert/strict";
import vm from "node:vm";
import { SHARED_FILES } from "../scripts/build.mjs";
import { createBrowser, FakeElement, loadFunctions, PANEL_STATE_FUNCTIONS, panelStateStubs, plain, scrollingRoot } from "./helpers/fake-page.mjs";
import { functionSource, read, scriptPaths, sidebarHtml, sidebarJs, sidebarPaths } from "./helpers/sources.mjs";
import "./full-page/stop-and-save.mjs";
import "./full-page/review-images.mjs";
import "./full-page/page-reader.mjs";

// ===================== SCROLL PLAN =====================
{
  const { planScrollPositions: plan, MAX_PAGE_PARTS } = createBrowser({ root: scrollingRoot(800) }).api;
  assert.equal(MAX_PAGE_PARTS, 8);
  assert.deepEqual(plain(plan(800, 800)), { positions: [0], totalParts: 1 }, "a page that fits needs one image");
  assert.deepEqual(plain(plan(500, 800)), { positions: [0], totalParts: 1 }, "a short page never scrolls");
  assert.deepEqual(plain(plan(2000, 800)).positions, [0, 740, 1200], "parts overlap and the last ends at the bottom");
  assert.deepEqual(plain(plan(1540, 800)).positions, [0, 740], "no extra image when the second part reaches the bottom");
  for (const [height, view] of [[801, 800], [5000, 700], [3333, 123], [900, 2]]) {
    const { positions } = plan(height, view);
    if (positions.length === MAX_PAGE_PARTS) continue;
    assert.equal(positions.at(-1) + view, height, `the bottom of a ${height}px page is covered`);
    positions.slice(1).forEach((top, i) => assert.ok(top <= positions[i] + view, `no gap in a ${height}px page`));
  }
  const long = plan(50000, 800);
  assert.equal(long.positions.length, MAX_PAGE_PARTS, "very long pages are cut off");
  assert.ok(long.totalParts > MAX_PAGE_PARTS, "…and the caller can tell");
  assert.equal(long.positions[0], 0, "the cut keeps the top of the page");
}

// ===================== CAPTURE =====================
{
  // Whole page: one image per screen, pinned elements handled, page put back as it was.
  const root = scrollingRoot(2000);
  root.top = 321;
  const header = new FakeElement({ position: "fixed", style: "color: red;" });
  const toolbar = new FakeElement({ position: "sticky" });
  const text = new FakeElement();
  const browser = createBrowser({ root, elements: [header, toolbar, text] });
  const progress = [];
  const result = await browser.api.capture({ tab: browser.tab, onProgress: (part, count) => progress.push([part, count]) });

  assert.deepEqual(plain(result), {
    images: [1, 2, 3].map((n) => `data:image/jpeg;base64,part${n}`), totalParts: 3, stopped: false,
  });
  assert.deepEqual(browser.captures.map((c) => c.top), [0, 740, 1200], "captured top to bottom");
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.deepEqual(browser.captures[0].styles, ["color: red;", null, null], "the first image keeps pinned headers");
  assert.match(browser.captures[1].styles[0], /opacity: 0 !important/, "fixed elements don't repeat");
  assert.match(browser.captures[1].styles[1], /position: relative !important;top: auto !important/, "sticky elements return to their place");
  assert.equal(browser.captures[2].styles[2], null, "ordinary elements are untouched");
  assert.equal(root.scrollTop, 321, "the scroll position is restored");
  assert.equal(header.getAttribute("style"), "color: red;", "original inline styles come back");
  assert.equal(toolbar.getAttribute("style"), null);
  assert.equal(root.getAttribute("style"), null, "the scroll-behavior override is removed");
  assert.equal(browser.page.window.__myLocalAiFullPage, undefined, "no state is left in the page");
}
{
  // Web apps that scroll an inner pane; a fixed shell around that pane must stay visible.
  const root = scrollingRoot(800);
  const pane = new FakeElement({ overflowY: "auto", clientHeight: 600, scrollHeight: 1500 });
  const smallPane = new FakeElement({ overflowY: "auto", clientHeight: 450, clientWidth: 200, scrollHeight: 4000 });
  const shell = new FakeElement({ position: "fixed", children: [pane] });
  const browser = createBrowser({ root, elements: [shell, pane, smallPane] });
  const result = await browser.api.capture({ tab: browser.tab });
  assert.deepEqual(browser.captures.map((c) => c.top), [0, 540, 900], "the largest scrolling pane is scrolled");
  assert.equal(result.images.length, 3);
  assert.equal(browser.captures[1].styles[0], null, "the container of the scrolled pane is not hidden");
  assert.equal(smallPane.scrollTop, 0);
}
{
  // A page that refuses to scroll gives one image, not the same one repeated.
  const root = scrollingRoot(3000);
  root.maxTop = 0;
  const browser = createBrowser({ root });
  const result = await browser.api.capture({ tab: browser.tab });
  assert.equal(result.images.length, 1);
  assert.ok(result.totalParts > 1, "the caller can say the rest is missing");
}

async function assertFailsAndRestores({ onCapture, signal, expected, message }) {
  const root = scrollingRoot(5000);
  root.top = 50;
  const header = new FakeElement({ position: "fixed" });
  const browser = createBrowser({ root, elements: [header], onCapture });
  await assert.rejects(browser.api.capture({ tab: browser.tab, signal }), expected, message);
  assert.equal(root.scrollTop, 50, `${message}: scroll restored`);
  assert.equal(header.getAttribute("style"), null, `${message}: styles restored`);
  return browser;
}
{
  const switched = await assertFailsAndRestores({
    onCapture: (browser) => { if (browser.captures.length === 2) browser.activeTabId = 99; },
    expected: { code: "PAGE_CHANGED" },
    message: "switching tabs mid-capture cancels it",
  });
  assert.equal(switched.captures.length, 2, "no more pictures of the other tab");

  // A reload wipes the state startPageCapture() left behind.
  const root = scrollingRoot(5000);
  const browser = createBrowser({ root, onCapture: (b) => { delete b.page.window.__myLocalAiFullPage; } });
  await assert.rejects(browser.api.capture({ tab: browser.tab }), { code: "PAGE_CHANGED" }, "a reload cancels the capture");

  const controller = new AbortController();
  const cancelled = await assertFailsAndRestores({
    onCapture: () => controller.abort(),
    signal: controller.signal,
    expected: { name: "AbortError" },
    message: "cancelling stops the capture",
  });
  assert.equal(cancelled.captures.length, 1);
}
{
  // A new capture waits for a cancelled one to restore the page.
  const first = new AbortController();
  const browser = createBrowser({ root: scrollingRoot(1500), onCapture: () => first.abort() });
  const a = browser.api.capture({ tab: browser.tab, signal: first.signal });
  const b = browser.api.capture({ tab: browser.tab });
  await assert.rejects(a, { name: "AbortError" });
  assert.equal((await b).images.length, 2);
  const steps = browser.log.filter((name) => /PageCapture|restorePage/.test(name));
  assert.deepEqual(steps, ["startPageCapture", "restorePage", "startPageCapture", "restorePage"], "captures never overlap");
}

// ===================== SIDEBAR: SEVERAL IMAGES PER MESSAGE =====================
{
  // Nano: every image becomes its own padded image part.
  let prompted;
  const sandbox = loadFunctions(["streamNano"], {
    abortController: { signal: null },
    session: null,
    base64ToImageBlob: (data) => `blob:${data}`,
    padImageToSquare: async (blob) => `padded:${blob}`,
    renderStreamingText() { }, scrollToBottom() { }, finalizeMessage() { },
  });
  const chat = { promptStreaming: async (prompt) => { prompted = prompt; return ["ok"]; } };
  await sandbox.streamNano("hi", {}, ["A", "B"], chat);
  assert.deepEqual(plain(prompted), [{
    role: "user",
    content: [{ type: "text", value: "hi" }, { type: "image", value: "padded:blob:A" }, { type: "image", value: "padded:blob:B" }],
  }]);
  await sandbox.streamNano("hi", {}, [], chat);
  assert.equal(prompted, "hi", "a message without images stays a plain string");
}
{
  // Ollama: the newest message sends all its images; older ones send a note in their place,
  // so a full-page screenshot is not uploaded again on every later turn.
  let body;
  const sandbox = loadFunctions(["ollamaPromptStreaming", "ollamaRequestBody", "ollamaChatMessages", "ollamaTextMessage",
    "ollamaLatestMessage", "earlierImagesNote", "ollamaHistoryBudgetChars", "ollamaThinkingEnabled", "newestTurnsWithin", "messageText",
    "modelHistory", "ollamaSystemContent", "chatSummaryBlock"], {
    CHAT_SUMMARY_ROLE: "summary",
    getOllamaUrl: () => "http://x", getOllamaModel: () => "m", getSystemPrompt: () => "sys",
    chatHistory: [{ role: "user", content: "old", images: ["A"] }, { role: "assistant", content: "a" },
      { role: "user", content: "has __IMG__ typed" }, { role: "user", content: "page", images: ["B", "C"] }],
    tempSlider: { value: "1" }, topkSlider: { value: "3" }, modelSupportsThinking: false, ollamaThinkingSelect: { value: "off" },
    OLLAMA_CONTEXT_TOKENS: 8192, OLLAMA_REPLY_RESERVE_TOKENS: 2048, OLLAMA_TOKENS_PER_IMAGE: 600, CHARS_PER_TOKEN: 3,
    GENERATION_TIMEOUT_MS: 1, getAnswerTokenCap: () => null,
    fetchWithTimeout: async (url, options) => { body = JSON.parse(options.body); return { ok: true, body: { getReader() { } } }; },
  });
  await sandbox.ollamaPromptStreaming("page", null);
  assert.deepEqual(body.messages.slice(1).map((m) => [m.content, m.images]),
    [["old\n\n(1 image was shown earlier.)", undefined], ["a", undefined], ["has __IMG__ typed", undefined], ["page", ["B", "C"]]],
    "only the newest message carries images, and typed text that looks like the old image marker stays text");
  assert.equal("num_predict" in body.options, false, "no answer-length cap means no num_predict");
  assert.equal(body.options.num_ctx, 8192, "the context size is set on purpose");
  assert.equal("think" in body, false, "a model that cannot think gets no think flag");
}
{
  // Firebase: one inlineData part per image.
  const sandbox = { window: {}, console };
  // firebase-backend.js reads these helpers at load time, as sidebar.html loads them before it.
  for (const helper of ["firebase-prompt", "firebase-settings", "firebase-routing", "firebase-shrink", "firebase-help", "firebase-cloud-deadline", "firebase-device", "firebase-background-download", "firebase-model-cache"]) {
    vm.runInNewContext(read(`providers/${helper}.js`), sandbox);
  }
  vm.runInNewContext(read("providers/firebase-backend.js"), sandbox);
  const { buildRequest } = sandbox.window.MYLOCALAI_PROVIDERS.firebase;
  assert.equal(buildRequest("q", []), "q");
  assert.deepEqual(plain(buildRequest("q", ["A", "B"])), ["q",
    { inlineData: { data: "A", mimeType: "image/jpeg" } }, { inlineData: { data: "B", mimeType: "image/jpeg" } }]);
}
{
  // Storage full: images go before any chat is deleted, and the open chat keeps its own copy.
  let stored = "";
  const openMessage = { role: "user", content: "q", images: ["x".repeat(500)] };
  const notes = [];
  const sandbox = loadFunctions(["saveAllSessions", "tryWriteSessions", "freeSessionStorage", "withoutImages", "warnChatSaveProblem"], {
    shownChatSaveWarnings: new Set(),
    appendChatNote: (text) => notes.push(text),
    logDebug() { }, logWarn() { },
    chatSessions: [
      { id: "new", title: "New one", history: [openMessage] },
      { id: "old", title: "Old one", history: [{ role: "user", content: "p", images: ["y".repeat(500)] }, { role: "assistant", content: "keep" }] },
    ],
    localStorage: { setItem(_key, value) { if (value.length > 800) throw new Error("QuotaExceededError"); stored = value; } },
  }, { consts: ["CHAT_SAVE_WARNINGS"] });
  assert.equal(sandbox.saveAllSessions("new"), "images-dropped");
  assert.equal(notes.length, 1, "the user is told old screenshots were removed");
  assert.match(notes[0], /screenshots in older saved chats were removed to save "New one"/, "the note names the saved chat");
  const saved = JSON.parse(stored);
  assert.deepEqual(saved.map((s) => s.id), ["new", "old"], "no chat is deleted while dropping images is enough");
  assert.deepEqual([saved[1].history[0].content, saved[1].history[0].images], ["p", undefined], "the oldest chat loses its images first");
  assert.equal(saved[1].history[1].content, "keep");
  assert.equal(saved[0].history[0].images.length, 1, "newer images stay when they fit");
  assert.equal(openMessage.images.length, 1, "the open chat's message objects are not modified");

  sandbox.localStorage.setItem = (_key, value) => { if (value.length > 90) throw new Error("full"); stored = value; };
  assert.equal(sandbox.saveAllSessions("new"), "chats-dropped");
  assert.deepEqual(JSON.parse(stored).map((s) => s.id), ["new"], "whole chats are dropped only as a last resort");
  assert.equal(JSON.parse(stored)[0].history[0].images, undefined, "the saved chat's own screenshots went before any whole chat");
  assert.match(notes.at(-1), /oldest saved chats were deleted/, "and the user is told");

  // Nothing fits: the save fails, and the user is warned once, not after every reply.
  sandbox.localStorage.setItem = () => { throw new Error("QuotaExceededError"); };
  const noteCount = notes.length;
  assert.equal(sandbox.saveAllSessions("new"), "failed");
  assert.equal(sandbox.saveAllSessions("new"), "failed");
  assert.equal(notes.length, noteCount + 1, "a failed save warns once per panel");
  assert.match(notes.at(-1), /could not be saved/);

  // A normal save adds no note.
  sandbox.localStorage.setItem = (_key, value) => { stored = value; };
  assert.equal(sandbox.saveAllSessions(), "saved");
  assert.equal(notes.length, noteCount + 1);

  // A save for no chat (startup migration, deleting a chat) has no chat to name: console only.
  sandbox.shownChatSaveWarnings.clear();
  sandbox.localStorage.setItem = () => { throw new Error("QuotaExceededError"); };
  assert.equal(sandbox.saveAllSessions(), "failed");
  assert.equal(notes.length, noteCount + 1, "no note that would name the wrong chat");
}
{
  // Prompt bar state: several images, the send button, and cancelling a running capture.
  const preview = [];
  const stateErrors = [];
  const sandbox = loadFunctions(["setAttachedImages", "clearAttachedImage", "endPageCapture", "updateSendButton", ...PANEL_STATE_FUNCTIONS], {
    ...panelStateStubs("idle", stateErrors),
    attachedImages: [], attachedImagesNote: "", attachmentSource: "auto", attachedPage: null, pageCapture: null,
    userInput: { value: "" }, btnSend: { disabled: true }, fileUpload: { value: "x" },
    imagePreviewCard: { classList: { add() { }, remove() { } } }, imagePreviewThumbs: { replaceChildren() { } }, imagePreviewText: {},
    showImagePreview: (urls, label) => preview.push([urls.length, label]),
    closeImageViewer() { },
  }, { consts: ["PANEL_TRANSITIONS", "ATTACHMENT_TRANSITIONS"] });
  sandbox.setAttachedImages(["data:image/jpeg;base64,A", "data:image/jpeg;base64,B"], "Whole page", { note: "note" });
  assert.deepEqual([...sandbox.attachedImages], ["A", "B"]);
  assert.equal(sandbox.attachedImagesNote, "note");
  assert.equal(sandbox.attachmentSource, "user", "a page capture is the user's own choice, never auto-replaced");
  assert.equal(sandbox.btnSend.disabled, false, "images alone can be sent");
  assert.deepEqual(preview, [[2, "Whole page"]]);

  const controller = new AbortController();
  assert.equal(sandbox.setPanelState("capturing"), true);
  sandbox.pageCapture = { cancel: controller, stop: new AbortController() };
  sandbox.userInput.value = "typed";
  sandbox.updateSendButton();
  assert.equal(sandbox.btnSend.disabled, true, "no sending while a capture is still adding images");
  sandbox.clearAttachedImage();
  assert.equal(controller.signal.aborted, true, "removing the preview cancels the capture");
  assert.equal(sandbox.pageCapture, null);
  assert.equal(sandbox.panelState, "idle", "cancelling a capture returns the panel to idle");
  assert.deepEqual([...sandbox.attachedImages], []);
  assert.equal(sandbox.attachedImagesNote, "");
  assert.equal(sandbox.attachmentSource, "none");
  assert.equal(sandbox.btnSend.disabled, false, "typed text can be sent again");

  // Clearing the prompt bar while an answer is sent must leave the answer's state alone.
  assert.equal(sandbox.setPanelState("generating"), true);
  sandbox.clearAttachedImage();
  assert.equal(sandbox.panelState, "generating", "clearing images doesn't end an answer");
  sandbox.updateSendButton();
  assert.equal(sandbox.btnSend.disabled, true, "no sending while an answer streams");
  assert.deepEqual(stateErrors, [], "no illegal state changes");
}

// ===================== WIRING =====================
assert.ok(SHARED_FILES.includes("features"), "features/full-page-capture.js must ship in every edition");
assert.ok(scriptPaths.indexOf("features/full-page-capture.js") >= 0 &&
  scriptPaths.indexOf("features/full-page-capture.js") < scriptPaths.indexOf(sidebarPaths[0]), "it loads before the sidebar scripts");
assert.match(sidebarHtml, /id="attach-menu"[\s\S]*id="btn-screenshot-page"[\s\S]*Screenshot whole page/, "the + menu offers the whole page");
assert.match(sidebarHtml, /id="image-preview-thumbs"/);
assert.match(sidebarJs, /btnScreenshotPage\.addEventListener\("click", screenshotFullPageFromMenu\)/);
assert.match(functionSource(sidebarJs, "screenshotFullPageFromMenu"), /\{\s*closeAttachMenu\(\);\s*const granted = await requestTabAccess\(\);/,
  "site access is requested while the click still counts as a user gesture");
assert.match(functionSource(sidebarJs, "refreshAutoScreenshot"), /if \(!mayAttachAutoScreenshot\(\)\) return;/, "auto screenshots stay out of a running capture");
assert.match(functionSource(sidebarJs, "mayAttachAutoScreenshot"), /!isCapturing\(\)/, "a running capture owns the prompt bar");
assert.match(functionSource(sidebarJs, "sendMessage"), /if \(panelState !== "idle"\) return;/, "Enter can't send half a capture");
assert.match(functionSource(sidebarJs, "sendMessageNow"), /if \(attachedImagesNote\) promptPreamble\.push\(attachedImagesNote\);/, "the model is told the images are one page");
assert.match(functionSource(sidebarJs, "processImage"), /if \(isCapturing\(\)\) clearAttachedImage\(\);/, "the user's own image cancels a capture");
assert.match(read(".githooks/pre-commit"), /node tests\/full-page-checks\.mjs/, "the pre-commit hook should run these checks");

console.log("Full-page checks passed");
