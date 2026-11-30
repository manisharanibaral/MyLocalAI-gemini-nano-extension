// A full localStorage (about 5 MB in the real panel), run against the booted panel.
// Part of tests/structure-checks.mjs. Checks that saveAllSessions (chat/session-storage.js)
// frees space in the promised order and always tells the user: never a silent data loss.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeOllama } from "./fake-models.mjs";

const savedChats = (panel) => JSON.parse(panel.evaluate('localStorage.getItem("chatSessions")') || "[]");
const notes = (panel) => panel.element("#messages").children.filter((el) => el.className === "msg-note").map((el) => el.textContent);
const oldChat = (id, content, images) => ({ id, title: id, timestamp: 1, history: [{ role: "user", content, ...(images ? { images } : {}) }] });

async function panelWithSavedChats(chats, storageQuotaChars) {
  const panel = bootPanel({ globals: { fetch: fakeOllama().fetch }, storage: { chatSessions: JSON.stringify(chats) }, storageQuotaChars });
  await until(() => panel.evaluate("activeBackend") === "ollama", "the Ollama backend");
  return panel;
}

async function send(panel, text) {
  await panel.evaluate(`sendMessage(${JSON.stringify(text)})`);
  await until(() => panel.evaluate("panelState") === "idle", "the reply to finish");
}

// ===================== SCREENSHOTS GO FIRST, THEIR TEXT STAYS =====================
{
  const screenshot = "A".repeat(40_000); // one base64 JPEG
  const panel = await panelWithSavedChats([oldChat("old", "look at this page", [screenshot])], 45_000);
  await send(panel, `new question that no longer fits ${"q".repeat(6_000)}`); // 40k + 6k > 45k

  const chats = savedChats(panel);
  assert.equal(chats.length, 2, "the new chat is saved and the old one is kept");
  const old = chats.find((c) => c.id === "old");
  assert.equal(old.history[0].content, "look at this page", "the old chat keeps its text");
  assert.equal("images" in old.history[0], false, "only its screenshot was given up");
  assert.equal(notes(panel).length, 1, "the user is told");
  assert.match(notes(panel)[0], /Storage is full, so screenshots in older saved chats were removed/);

  await send(panel, "and another one");
  assert.equal(notes(panel).length, 1, "the same warning is shown once per panel, not after every reply");
}

// ===================== THEN THE OLDEST CHATS =====================
{
  const longText = "x".repeat(20_000);
  const panel = await panelWithSavedChats([oldChat("newer", longText), oldChat("oldest", longText)], 42_000);
  await send(panel, `one more chat ${"q".repeat(5_000)}`); // 20k + 20k + 5k > 42k

  const ids = savedChats(panel).map((c) => c.id);
  assert.ok(ids.includes(panel.evaluate("currentSessionId")), "the open chat is saved");
  assert.ok(!ids.includes("oldest"), "the oldest chat made room");
  assert.ok(ids.includes("newer"), "a newer one is kept when that was enough");
  assert.match(notes(panel).join("\n"), /the oldest saved chats were deleted to save "one more chat/);
}

// ===================== NOTHING FITS: SAY SO =====================
{
  const panel = await panelWithSavedChats([], 2_000); // smaller than a single chat
  await send(panel, "q".repeat(3_000));
  assert.deepEqual(savedChats(panel), [], "nothing could be written");
  assert.match(notes(panel).join("\n"), /could not be saved: browser storage is full/,
    "the user learns this chat is not saved, instead of finding out later");
  assert.equal(panel.evaluate("chatHistory.length"), 2, "the open chat itself is still on screen");
}
