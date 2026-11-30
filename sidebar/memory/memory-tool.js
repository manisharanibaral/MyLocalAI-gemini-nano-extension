// The memory tool: after a reply, the model may create, update or delete one memory.
// Small on-device models are not reliable at free-form tool calling, so the "call" is one JSON
// object constrained by MEMORY_TOOL_SCHEMA, asked in a separate one-shot prompt. That keeps the
// chat's own context free of tool instructions, and every call is checked by memory-store.js.
"use strict";

// ===================== THE TOOL CALL =====================
const MEMORY_TOOL_ACTIONS = ["none", "create", "update", "delete"];

const MEMORY_TOOL_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: MEMORY_TOOL_ACTIONS },
    id: { type: "string" },
    title: { type: "string", maxLength: MAX_MEMORY_TITLE_CHARS },
    description: { type: "string", maxLength: MAX_MEMORY_DESCRIPTION_CHARS },
  },
  // Only the two fields every save needs are required: each extra required field is one more
  // thing a small model can get wrong. "description" stays required because with only "action"
  // required, gemini-3.5-flash-lite answered {"action":"create"} with nothing to save.
  // "id" is only for update/delete, and a missing title is made from the description
  // (memoryTitleFromDescription).
  // A "none" reply sends "" (the prompt says so), so the required field costs no made-up text.
  required: ["action", "description"],
  additionalProperties: false,
};

// A cheap word test before the model call, which on Gemini Nano costs memory and battery.
function mightBeAboutUser(text) {
  return /\b(i|i'm|im|i've|i'd|i'll|my|me|mine|myself|remember|forget|call me)\b/i.test(text);
}

function buildMemoryToolPrompt(userText, memories) {
  const saved = memories.length ? memories.map(savedMemoryLine).join("\n") : "(none yet)";
  return [
    // Kept short: this runs after many messages, often on Gemini Nano, so every token costs.
    "You keep a short memory of lasting facts about the user. Pick ONE action:",
    "create: new lasting fact (name, job, place, preference, goal, project, etc.) ",
    "update: changes a saved fact (give id).",
    "delete: forget a saved fact, or it is wrong (give id).",
    "none: anything else (one-off questions, other people, passwords, card numbers, already saved).",
    "",
    "Saved:",
    saved,
    "",
    "Message:",
    `"""\n${userText.slice(0, MAX_MEMORY_INPUT_CHARS)}\n"""`,
    "",
    'JSON only. description = one short sentence ("" for none); title optional (2-5 words). Example: {"action":"create","description":"Prefers answers in Python."}',
  ].join("\n");
}

// One memory in the tool prompt's "Saved" list: "id: title". The full description is left
// out to save tokens; a memory without a title shows its description, cut short instead.
function savedMemoryLine(memory) {
  const title = String(memory.title ?? "").trim();
  const label = title || String(memory.description ?? "").trim().slice(0, MAX_SAVED_MEMORY_HINT_CHARS);
  return `${memory.id}: ${label}`;
}

// Models wrap JSON in prose or ``` fences now and then, so take the first {...} object.
// Returns a valid call, or { action: "none" } for anything unusable.
function parseMemoryToolCall(text) {
  const match = /\{[\s\S]*\}/.exec(String(text ?? ""));
  if (!match) return { action: "none" };
  let call;
  try {
    call = JSON.parse(match[0]);
  } catch (_) {
    return { action: "none" };
  }
  if (!call || !MEMORY_TOOL_ACTIONS.includes(call.action)) return { action: "none" };
  const description = typeof call.description === "string" ? call.description : "";
  const title = typeof call.title === "string" && call.title.trim() ? call.title : memoryTitleFromDescription(description);
  return {
    action: call.action,
    id: typeof call.id === "string" ? call.id.trim() : "",
    title,
    description,
  };
}

// The title is optional for the model, but the store and Memory panel need one. It is the
// description without its "The user is a" start, up to the title limit, cut at a word:
// "The user is a software developer." → "Software developer". (The old first-5-words rule
// made "The user is a software", and every title started "The user…", so the tool's Saved
// list could not tell facts apart.) "" stays "", so an empty call is still refused.
function memoryTitleFromDescription(description) {
  const sentence = String(description).replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  const fact = sentence.replace(USER_SUBJECT_START, "") || sentence;
  return capitalizeFirst(cutAtWord(fact, MAX_MEMORY_TITLE_CHARS));
}

// "The user is a", "The user's", "User is an", "The user " at the start of a description.
// Verbs other than "is" are kept: "Prefers Python" means more than "Python".
const USER_SUBJECT_START = /^(?:the\s+)?user(?:'s\s+|\s+is\s+(?:an?\s+)?|\s+)/i;

function cutAtWord(text, maxChars) {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  return lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
}

function capitalizeFirst(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Runs a parsed call against the store. Returns { action, ok, memory?, error? }.
// chatId tags a new memory with the chat it was learned in (see deleteMemoriesFromChat).
function applyMemoryToolCall(call, chatId = null) {
  switch (call.action) {
    case "create":
      return { action: "create", ...createMemory({ title: call.title, description: call.description, source: "auto", chatId }) };
    case "update":
      return { action: "update", ...updateMemory(call.id, { title: call.title, description: call.description }) };
    case "delete":
      return { action: "delete", ...deleteMemory(call.id) };
    default:
      return { action: "none", ok: false };
  }
}

// ===================== THE MEMORY CHECK: ONE EXPLICIT STATE MACHINE =====================
// Each message the user sends gets one check, which moves through these stages:
//
//   start ──► skipped                       (learning off, no model, or nothing about the user)
//   start ──► asking ──► applying ──► done  (the model answered; its call ran against the store)
//                │           │
//                └───────────┴──► failed    (the model call failed or timed out, or an
//                                            unexpected error stopped the check)
//
// Checks run in the background and may overlap, so each has its own record. lastMemoryCheck
// is the newest one: the debug panel shows it, so "why wasn't it saved?" needs no console.
const MEMORY_CHECK_TRANSITIONS = {
  start: ["skipped", "asking", "failed"],
  asking: ["applying", "failed"],
  applying: ["done", "failed"],
  skipped: [],
  failed: [],
  done: [],
};

let lastMemoryCheck = null;

function startMemoryCheck(chatId) {
  lastMemoryCheck = { stage: "start", chatId, detail: "" };
  return lastMemoryCheck;
}

// Returns false (and logs) when the diagram does not allow the move; the stage is unchanged.
// detail says why it ended (skip reason, error, or the action taken).
function moveMemoryCheck(check, next, detail = "") {
  if (!MEMORY_CHECK_TRANSITIONS[check.stage]?.includes(next)) {
    logError(`Memory check cannot go from "${check.stage}" to "${next}"`);
    return false;
  }
  check.stage = next;
  check.detail = detail;
  logDebug(`Memory check: ${next}${detail ? ` (${detail})` : ""}`);
  refreshDebugPanel();
  return true;
}

function describeMemoryCheck() {
  if (!lastMemoryCheck) return "—";
  return lastMemoryCheck.detail ? `${lastMemoryCheck.stage} · ${lastMemoryCheck.detail}` : lastMemoryCheck.stage;
}

// Why a message gets no model call at all, or "" when it should be checked.
// Most messages ("explain HTTPS") say nothing about the user, and skipping them saves a call.
function memoryCheckSkipReason(userText) {
  if (!isMemoryLearningEnabled()) return "learning off";
  if (!activeBackend) return "no model";
  if (!mightBeAboutUser(userText)) return "not about the user";
  return "";
}

// Notes go only to the chat the message was sent in; the user may have switched chats since.
function noteInChat(chatId, text) {
  if (chatId === currentSessionId) appendChatNote(text);
}

// ===================== AFTER EACH MESSAGE =====================
// Only the text the user typed is used, never selected text, page text or screenshots: a web
// page must not be able to plant memories about the user.
// Never rejects: the caller does not await it, so an unexpected error must end the check as
// "failed" (and say so in the chat) instead of leaving it stuck or as an unhandled rejection.
async function learnFromMessage(userText, chatId) {
  const check = startMemoryCheck(chatId);
  try {
    await runMemoryCheck(check, userText, chatId);
  } catch (err) {
    logError("Memory check crashed:", err);
    moveMemoryCheck(check, "failed", err?.message || "unexpected error");
    noteInChat(chatId, memoryFailedMessage(err));
  }
}

// The check's own stages. Model failures are handled here; anything else reaches learnFromMessage.
async function runMemoryCheck(check, userText, chatId) {
  const skipReason = memoryCheckSkipReason(userText);
  if (skipReason) {
    moveMemoryCheck(check, "skipped", skipReason);
    return;
  }

  moveMemoryCheck(check, "asking");
  let call;
  try {
    call = await askModelForMemoryCall(userText);
  } catch (err) {
    logWarn("Memory tool failed:", err.message);
    moveMemoryCheck(check, "failed", err.message);
    noteInChat(chatId, memoryFailedMessage(err));
    return;
  }

  moveMemoryCheck(check, "applying", call.action);
  const result = applyMemoryToolCall(call, chatId);
  moveMemoryCheck(check, "done", memoryResultDetail(result));
  if (result.action !== "none" && !result.ok) logWarn("Memory tool call refused:", result.error, call);
  const note = memoryResultMessage(result);
  if (note) noteInChat(chatId, note);
  refreshMemoryPanel();
}

// The wait must outlast a provider's own cloud deadline (see MEMORY_TOOL_TIMEOUT_MS).
async function askModelForMemoryCall(userText) {
  const prompt = buildMemoryToolPrompt(userText, readMemories());
  const answer = await askActiveBackendForJson(prompt, MEMORY_TOOL_SCHEMA, { timeoutMs: MEMORY_TOOL_TIMEOUT_MS });
  return parseMemoryToolCall(answer);
}

function memoryResultDetail(result) {
  if (result.action === "none") return "nothing to save";
  return result.ok ? `${result.action}d` : `${result.action} refused: ${result.error}`;
}

// Saving and forgetting are shown in the chat, so nothing is learned behind the user's back.
// Returns the note's text, or "" when there is nothing to tell.
function memoryResultMessage(result) {
  if (result.ok && result.action === "create") return `🧠 Remembered: ${result.memory.title}`;
  if (result.ok && result.action === "update") return `🧠 Memory updated: ${result.memory.title}`;
  if (result.ok && result.action === "delete") return `🧠 Forgot: ${result.memory.title}`;
  if (result.error === "full") return memoryFullMessage();
  return "";
}

// A failed check is shown too: with "Learn about me" on, silence reads as "nothing to save".
function memoryFailedMessage(err) {
  const reason = err?.name === "TimeoutError" ? "the model took too long to answer" : (err?.message || "unknown error");
  return `🧠 Couldn't check this message for memories (${reason}). Nothing was saved; you can add it with Memory → + Add.`;
}

function memoryFullMessage() {
  return `🧠 Memory is full (at most ${MAX_MEMORIES} memories or ${MAX_MEMORY_TOTAL_CHARS.toLocaleString()} characters), ` +
    "so this wasn't saved. Open Memory at the top and delete some to make room.";
}
