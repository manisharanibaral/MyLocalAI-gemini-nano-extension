// "Add page text" in the + menu: the readable text of the open tab, cleaned of menus, ads and
// scripts by features/page-reader.js, opened in the context editor so the user can check and
// trim it before it goes to the model. Works with every model: it is text, not an image.
"use strict";

const PROTECTED_PAGE_TEXT_MESSAGE = "Chrome doesn't let extensions read this page (browser pages like the New Tab or Web Store are protected).";
const EMPTY_PAGE_TEXT_MESSAGE = "This page has no text to read. Try \"Screenshot this tab\" instead.";

// Promises privacy only when the active backend keeps everything on this computer.
function pageTextAccessMessage() {
  const base = "MyLocalAI needs permission to see the page to read its text.";
  return answersStayOnDevice()
    ? `${base} The text stays on your device.`
    : `${base} Text you send goes to the model, which runs off this device.`;
}

async function addPageTextFromMenu() {
  closeAttachMenu();
  const granted = await requestTabAccess(); // first await: keeps the click's gesture
  if (!granted) {
    showAttachNotice(pageTextAccessMessage());
    return;
  }
  const page = await readActivePageText();
  if (!page) return;
  if (!page.text.trim()) {
    showAttachNotice(EMPTY_PAGE_TEXT_MESSAGE);
    return;
  }
  hideAttachNotice();
  openContextEditor({ text: page.text, name: pageTextName(page), source: "page", note: pageTextNote(page) });
}

// panelState "reading" blocks Send while the page is read, like an attached file. Returns the
// page reader's result, or null after telling the user why there is none.
async function readActivePageText() {
  if (panelState !== "idle" || isEditingContext()) {
    showAttachNotice("Wait until the panel is idle, then add the page again.");
    return null;
  }
  setPanelState("reading");
  updateSendButton();
  showAttachNotice("Reading this page…", { sticky: true });
  try {
    const tab = await getActiveTab();
    if (!tab) throw new Error("No active tab");
    return await window.MyLocalAIPageReader.readTab(tab.id, MAX_PAGE_TEXT_CHARS);
  } catch (err) {
    logWarn("Could not read the page:", err);
    showAttachNotice(PROTECTED_PAGE_TEXT_MESSAGE);
    return null;
  } finally {
    setPanelState("idle");
    updateSendButton();
  }
}

// The page title, or its address when the page has none.
function pageTextName(page) {
  if (page.title) return page.title;
  try { return new URL(page.url).hostname || "this page"; } catch (_) { return "this page"; }
}

// Very long pages are cut by the reader itself, so the editor never holds a whole book.
function pageTextNote(page) {
  if (!page.truncated) return "";
  return `page cut at ${page.text.length.toLocaleString()} of ${page.totalChars.toLocaleString()}`;
}
