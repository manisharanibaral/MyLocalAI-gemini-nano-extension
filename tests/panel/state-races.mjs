// Timing cases around the two state machines (core/backend-state.js, core/panel-state.js):
// something else happens while an idle unload, a model reload or a save is still running.
// Part of tests/structure-checks.mjs: runs the booted panel against fake models.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeNano, fakeOllama } from "./fake-models.mjs";

async function ollamaPanel(storage, storageQuotaChars) {
  const ollama = fakeOllama();
  const panel = bootPanel({ globals: { fetch: ollama.fetch }, storage, storageQuotaChars });
  await until(() => panel.evaluate("activeBackend") === "ollama", "the Ollama backend");
  return { ollama, panel };
}

async function nanoPanel() {
  const nano = fakeNano();
  const panel = bootPanel({ globals: { LanguageModel: nano.LanguageModel } });
  await until(() => panel.evaluate("activeBackend") === "nano", "the Nano backend");
  return { nano, panel };
}

// Holds Ollama's keep_alive:0 request open until the test calls releaseUnload().
const SLOW_OLLAMA_UNLOAD = "var releaseUnload; unloadOllamaModel = () => new Promise((resolve) => { releaseUnload = resolve; });";

// ===================== A SEND DURING AN IDLE UNLOAD WINS =====================
{
  const { ollama, panel } = await ollamaPanel();
  panel.evaluate(SLOW_OLLAMA_UNLOAD);
  const unloading = panel.evaluate("unloadModel()");
  assert.equal(panel.evaluate("backendState"), "unloading", "the unload is a state of its own while it runs");

  await panel.evaluate('sendMessage("during the unload")');
  assert.equal(ollama.chatBodies.length, 1, "the message is sent");
  assert.equal(panel.evaluate("backendState"), "ready");

  panel.evaluate("releaseUnload()");
  await unloading;
  assert.equal(panel.evaluate("backendState"), "ready", "the late unload doesn't mark the model unloaded");
}

// ===================== A SWITCH OR RESTART DURING AN IDLE UNLOAD WINS =====================
{
  const { panel } = await ollamaPanel();
  panel.evaluate(SLOW_OLLAMA_UNLOAD);
  let unloading = panel.evaluate("unloadModel()");
  panel.evaluate('connectBackend("ollama")'); // what a model switch does once its init succeeded
  panel.evaluate("releaseUnload()");
  await unloading;
  assert.equal(panel.evaluate("backendState"), "ready", "the newly connected model stays ready");

  unloading = panel.evaluate("unloadModel()");
  panel.evaluate("disconnectBackend()"); // the first step of a restart
  panel.evaluate("releaseUnload()");
  await unloading;
  assert.equal(panel.evaluate("backendState"), "none", "a restart's disconnect is not overwritten");
  assert.equal(panel.logs.error.filter((line) => line.includes("state cannot go")).length, 0,
    "a superseded unload ends quietly, without an illegal move");
}

// ===================== NANO RELOAD: READY BEFORE THE OLD TURNS COME BACK =====================
{
  const { panel } = await nanoPanel();
  await panel.evaluate("unloadModel()");
  assert.equal(panel.evaluate("backendState"), "unloaded");
  // New chat during the restore must reset the session, and resetNanoChat() skips an unloaded
  // model, so the state has to be ready by the time the restore starts.
  panel.evaluate("var stateDuringRestore; const realRestore = restoreNanoContext; " +
    "restoreNanoContext = (history, reserve) => { stateDuringRestore = backendState; return realRestore(history, reserve); }");
  await panel.evaluate("ensureModelLoaded()");
  assert.equal(panel.evaluate("stateDuringRestore"), "ready");
  assert.equal(panel.evaluate("backendState"), "ready");
}

// ===================== STOP WHILE THE MODEL RELOADS SENDS NOTHING =====================
{
  const { nano, panel } = await nanoPanel();
  await panel.evaluate("unloadModel()");
  panel.evaluate("var releaseInit; const realInit = initNanoSession; " +
    "initNanoSession = async () => { await new Promise((resolve) => { releaseInit = resolve; }); return realInit(); }");
  const sending = panel.evaluate('sendMessage("stopped before it was sent")');
  assert.equal(panel.evaluate("abortController !== null"), true, "an answer can be stopped from its first moment");

  panel.evaluate("stopGeneration()");
  assert.equal(panel.evaluate("panelState"), "stopping");
  panel.evaluate("releaseInit()");
  await sending;
  assert.equal(nano.prompts, 0, "the stopped message never reaches the model");
  assert.equal(panel.evaluate("chatHistory.length"), 0, "and is not added to the chat");
  assert.equal(panel.evaluate("panelState"), "idle");

  panel.evaluate("stopGeneration()"); // Stop while idle changes nothing
  assert.equal(panel.evaluate("panelState"), "idle");
}

// ===================== STORAGE FULL: THE CHAT BEING SAVED IS NEVER THE ONE DELETED =====================
{
  const longText = "x".repeat(20_000);
  const chat = (id) => ({ id, title: id, timestamp: 1, history: [{ role: "user", content: longText }] });
  // Newest first, so "oldest" is last: the first chat a cleanup would delete.
  const { panel } = await ollamaPanel({ chatSessions: JSON.stringify([chat("newer"), chat("oldest")]) }, 41_000);
  panel.evaluate('loadConversation("oldest")');
  await panel.evaluate(`sendMessage(${JSON.stringify("q".repeat(2_000))})`);
  await until(() => panel.evaluate("panelState") === "idle", "the reply to finish");

  const ids = JSON.parse(panel.evaluate('localStorage.getItem("chatSessions")')).map((c) => c.id);
  assert.deepEqual(ids, ["oldest"], "the reopened chat is kept; the other one made room");
  const notes = panel.element("#messages").children.filter((el) => el.className === "msg-note").map((el) => el.textContent);
  assert.match(notes.join("\n"), /the oldest saved chats were deleted to save "/, "the note names the chat that was saved");
}

// ===================== BLOCKED STORAGE: THE DEBUG SWITCH WARNS ONCE =====================
{
  const { panel } = await ollamaPanel();
  panel.evaluate('localStorage.getItem = () => { throw new Error("blocked"); }');
  panel.evaluate('logDebug("one"); logDebug("two"); logDebug("three")');
  const warnings = panel.logs.warn.filter((line) => line.includes("debug-log setting"));
  assert.equal(warnings.length, 1, "one warning, not one per logDebug call");
  assert.deepEqual(panel.logs.log, [], "and debug output stays off");
}
