// Saved chats in localStorage (the panel's own, per edition; see saveAllSessions for limits).
"use strict";

// ===================== CONVERSATION STORAGE =====================
function loadSessions() {
  try {
    if (localStorage.getItem("chatSessions") !== null) {
      chatSessions = readStoredSessions();
    } else {
      // Migration: Check for old single-chat format
      const oldSaved = localStorage.getItem("chatHistory");
      if (oldSaved) {
        const oldHistory = JSON.parse(oldSaved);
        if (oldHistory && oldHistory.length > 0) {
          chatSessions = [{
            // Own id, not currentSessionId: the fresh chat opened at startup uses that
            // one and would overwrite the migrated history on its first save.
            id: `migrated-${Date.now()}`,
            title: extractTitle(oldHistory),
            history: oldHistory.map(upgradeLegacyImageMessage),
            timestamp: Date.now()
          }];
          localStorage.removeItem("chatHistory");
          saveAllSessions();
        }
      }
    }
  } catch (e) {
    logWarn("Could not load sessions", e);
  }
}

// The saved list as it is in storage right now. Another window's panel writes the same key,
// so every change starts from this instead of from the copy loaded when this panel opened.
function readStoredSessions() {
  try {
    const stored = JSON.parse(localStorage.getItem("chatSessions")) || [];
    return stored.map(s => ({ ...s, history: (s.history || []).map(upgradeLegacyImageMessage) }));
  } catch (e) {
    logWarn("Could not read saved chats", e);
    return chatSessions; // unreadable storage must not wipe the list we have
  }
}

// Keeps History current while another window's panel saves or deletes chats.
// The storage event fires only in the other extension pages, never in the one that wrote.
function watchSessionsFromOtherPanels() {
  window.addEventListener("storage", (event) => {
    if (event.key !== "chatSessions" && event.key !== null) return; // null: storage was cleared
    chatSessions = readStoredSessions();
    if (!historyPanel.classList.contains("hidden")) renderHistoryList();
  });
}

// Ids are timestamps; two chats started in the same millisecond must still get their own.
function createSessionId() {
  let id = Date.now();
  while (String(id) === currentSessionId || chatSessions.some(s => s.id === String(id))) id += 1;
  return String(id);
}

// The open chat becomes a new, empty record. The previous chat keeps its id, so it stays
// in History instead of being overwritten by the next save.
function startNewChatRecord() {
  chatHistory = [];
  currentSessionId = createSessionId();
}

// Saved chats live in the panel's localStorage (about 5 MB per extension). Base64 screenshots
// fill that fast, so a save can fail with QuotaExceededError. Then space is freed (see
// freeSessionStorage) and the user is told what was given up, instead of losing it silently.
// savingId is the chat this save is for (saveConversation); it is never the one deleted to
// make room. Startup migration and deleting a chat pass none.
// Returns "saved" | "images-dropped" | "own-images-dropped" | "chats-dropped" | "failed".
function saveAllSessions(savingId = null) {
  if (tryWriteSessions()) return "saved";
  const outcome = freeSessionStorage(savingId);
  warnChatSaveProblem(outcome, chatSessions.find((s) => s.id === savingId));
  return outcome;
}

function tryWriteSessions() {
  try {
    localStorage.setItem("chatSessions", JSON.stringify(chatSessions));
    return true;
  } catch (err) {
    // Expected when storage is full (QuotaExceededError); the caller frees space and retries.
    logDebug(`Could not write saved chats (${err?.name || "error"}):`, err);
    return false;
  }
}

// What goes, least valuable first, until the save fits (other chats oldest first; the list is
// newest first, so the oldest is last):
//   1. screenshots in the other chats (their text stays)   → "images-dropped"
//   2. screenshots in the chat being saved                  → "own-images-dropped"
//   3. whole other chats                                    → "chats-dropped"
// The chat being saved is never deleted; if it still doesn't fit → "failed".
function freeSessionStorage(savingId) {
  const isSaving = (s) => s.id === savingId;
  for (let i = chatSessions.length - 1; i >= 0; i -= 1) {
    if (isSaving(chatSessions[i])) continue;
    chatSessions[i] = withoutImages(chatSessions[i]);
    if (tryWriteSessions()) return "images-dropped";
  }
  const savingIndex = chatSessions.findIndex(isSaving);
  if (savingIndex >= 0) {
    chatSessions[savingIndex] = withoutImages(chatSessions[savingIndex]);
    if (tryWriteSessions()) return "own-images-dropped";
  }
  for (let i = chatSessions.length - 1; i >= 0 && chatSessions.length > 1; i -= 1) {
    if (isSaving(chatSessions[i])) continue;
    chatSessions.splice(i, 1);
    if (tryWriteSessions()) return "chats-dropped";
  }
  return "failed";
}

// The note names the chat, because a reply can finish (and be saved) after the user opened
// another one: the note then appears in the open chat and must not say "this chat".
const CHAT_SAVE_WARNINGS = {
  "images-dropped": (title) => `Storage is full, so screenshots in older saved chats were removed to save "${title}". Their text is kept.`,
  "own-images-dropped": (title) => `Storage is full, so "${title}" was saved without its screenshots. Its text is kept.`,
  "chats-dropped": (title) => `Storage is full, so the oldest saved chats were deleted to save "${title}".`,
  failed: (title) => `⚠️ "${title}" could not be saved: browser storage is full. Delete some chats in History to free space.`,
};
// Each kind of warning is shown once per panel, so a full storage doesn't add a note per reply.
const shownChatSaveWarnings = new Set();

// savedChat is the chat this save was for, or undefined (startup migration, deleting a chat,
// or the chat could not be kept): then there is no chat to name, so the console has it only.
function warnChatSaveProblem(outcome, savedChat) {
  const describe = CHAT_SAVE_WARNINGS[outcome];
  if (!describe) return;
  logWarn(`Saving chats: ${outcome}`);
  if (!savedChat || shownChatSaveWarnings.has(outcome)) return;
  shownChatSaveWarnings.add(outcome);
  appendChatNote(describe(savedChat.title || "this chat"));
}

// A copy, because the open chat shares its message objects and still needs its images.
function withoutImages(savedSession) {
  const history = savedSession.history.map(({ images, ...message }) => message);
  return { ...savedSession, history };
}

// A user message is { role, content, images? }: the text, and its images as base64 JPEGs.
// Chats saved before images had their own field kept them inside the text, as
// "<text>__IMG__<base64>__IMG__<base64>…"; those are converted when read.
const LEGACY_IMAGE_MARKER = "__IMG__";

function upgradeLegacyImageMessage(message) {
  const isLegacy = message.role === "user" && !message.images &&
    String(message.content).includes(LEGACY_IMAGE_MARKER);
  if (!isLegacy) return message;
  const [content, ...images] = message.content.split(LEGACY_IMAGE_MARKER);
  return { ...message, content, images };
}

// A reply can finish after the user started or opened another chat, so the caller passes the
// chat the reply belongs to; by default that is the open one.
function saveConversation(sessionId = currentSessionId, history = chatHistory) {
  if (history.length === 0) return;

  chatSessions = readStoredSessions();
  const existingIndex = chatSessions.findIndex(s => s.id === sessionId);
  const sessionData = {
    id: sessionId,
    title: extractTitle(history),
    history: history.slice(-MAX_CHAT_MESSAGES),
    timestamp: Date.now()
  };

  if (existingIndex >= 0) {
    chatSessions[existingIndex] = sessionData;
  } else {
    chatSessions.unshift(sessionData); // Add to top
  }

  chatSessions = chatSessions.slice(0, MAX_SAVED_SESSIONS);

  saveAllSessions(sessionId);
  if (!historyPanel.classList.contains("hidden")) {
    renderHistoryList();
  }
}

// The text of a message; its images are kept apart, in message.images.
function messageText(message) {
  return String(message.content ?? "");
}

// A user prompt with selected text or an image note puts them first and the typed question
// after this marker. Titles and the chat view show only the question.
const USER_QUESTION_MARKER = "User Question:\n";

function userQuestionText(message) {
  const content = messageText(message);
  const at = content.indexOf(USER_QUESTION_MARKER);
  return at >= 0 ? content.slice(at + USER_QUESTION_MARKER.length) : content;
}

function extractTitle(history) {
  const firstUserMsg = history.find(m => m.role === "user");
  if (!firstUserMsg) return "New Chat";
  const content = userQuestionText(firstUserMsg).trim();
  return content.length > 35 ? content.substring(0, 35) + "..." : content;
}
