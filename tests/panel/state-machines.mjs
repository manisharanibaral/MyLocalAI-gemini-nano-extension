// The panel and backend state machines (core/panel-state.js, core/backend-state.js), the
// debug-log switch (core/log.js), Ollama capability detection and Nano token measuring.
// Part of tests/structure-checks.mjs: runs the booted panel against fake models.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeNano, fakeOllama } from "./fake-models.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ollamaPanel(options, storage) {
  const ollama = fakeOllama(options);
  const panel = bootPanel({ globals: { fetch: ollama.fetch }, storage });
  await until(() => panel.evaluate("activeBackend") === "ollama", "the Ollama backend");
  return { ollama, panel };
}

// ===================== PANEL: idle → generating → stopping → idle =====================
{
  const { ollama, panel } = await ollamaPanel({ answer: ["Half"], waitForStop: true });
  assert.equal(panel.evaluate("panelState"), "idle");

  const sending = panel.evaluate('sendMessage("question")');
  assert.equal(panel.evaluate("panelState"), "generating", "the state changes before the first await");
  assert.equal(panel.evaluate('setPanelState("capturing")'), false, "no page capture while answering");
  assert.equal(panel.evaluate("panelState"), "generating", "a refused move changes nothing");
  assert.equal(panel.logs.error.filter((line) => line.includes("state cannot go")).length, 1, "and is logged");
  panel.logs.error.length = 0; // that error was caused on purpose; keep the suite-wide check clean

  await panel.evaluate('sendMessage("second")'); // ignored while answering, without an error
  await until(() => ollama.chatBodies.length === 1, "the request to Ollama");
  await pause(20);
  panel.evaluate("stopGeneration()");
  assert.equal(panel.evaluate("panelState"), "stopping", "Stop moves to stopping at once");
  await sending;
  assert.equal(panel.evaluate("panelState"), "idle", "the panel is idle once the stream ended");
  assert.equal(ollama.chatBodies.length, 1, "the second Enter sent nothing");

  panel.evaluate("stopGeneration()"); // Stop while idle is harmless
  assert.equal(panel.evaluate("panelState"), "idle");
}

// ===================== PANEL: capturing blocks sending =====================
{
  const { ollama, panel } = await ollamaPanel();
  assert.equal(panel.evaluate('setPanelState("capturing")'), true);
  await panel.evaluate('sendMessage("during capture")');
  assert.equal(ollama.chatBodies.length, 0, "nothing is sent while a page capture runs");
  panel.evaluate('pageCapture = { cancel: new AbortController(), stop: new AbortController() }');
  panel.evaluate("clearAttachedImage()");
  assert.equal(panel.evaluate("panelState"), "idle", "✕ ends the capture");
  assert.equal(panel.evaluate("pageCapture"), null);
}

// ===================== BACKEND: none → ready ⇄ unloaded → none =====================
{
  const { ollama, panel } = await ollamaPanel();
  assert.equal(panel.evaluate("backendState"), "ready");

  await panel.evaluate("unloadModel()");
  assert.equal(panel.evaluate("backendState"), "unloaded", "idle unload");
  assert.equal(panel.evaluate("activeBackend"), "ollama", "the chosen backend stays chosen");
  await panel.evaluate("unloadModel()"); // a second timer firing does nothing
  assert.equal(panel.evaluate("backendState"), "unloaded");

  await panel.evaluate('sendMessage("after unload")');
  assert.equal(panel.evaluate("backendState"), "ready", "sending reloads the model");
  assert.equal(ollama.chatBodies.length, 1);

  // Count disconnects: restart must go through "none" before init connects again.
  panel.evaluate("var disconnects = 0; " +
    "const realDisconnect = disconnectBackend; disconnectBackend = () => { disconnects += 1; realDisconnect(); }");
  await panel.evaluate("restartSession()");
  assert.equal(panel.evaluate("disconnects"), 1, "restart disconnects before connecting again");
  assert.equal(panel.evaluate("backendState"), "ready");
  assert.equal(panel.evaluate("activeBackend"), "ollama");

  panel.evaluate("disconnectBackend()");
  assert.equal(panel.evaluate("markModelUnloaded()"), false, "a model that isn't connected can't be unloaded");
  assert.equal(panel.evaluate("backendState"), "none");
  panel.logs.error.length = 0; // caused on purpose
}

// ===================== BACKEND: Nano removed by Chrome =====================
{
  const nano = fakeNano();
  const panel = bootPanel({ globals: { LanguageModel: nano.LanguageModel } });
  await until(() => panel.evaluate("activeBackend") === "nano", "the Nano backend");
  nano.LanguageModel.availability = async () => "downloadable";
  assert.equal(await panel.evaluate("recoverIfNanoModelRemoved()"), true);
  assert.equal(panel.evaluate("backendState"), "unloaded", "the next send downloads it again");
  await panel.evaluate("startNewChat()");
  assert.equal(nano.created.length, 1, "New chat leaves an unloaded model unloaded");
}

// ===================== DEBUG LOGGING =====================
{
  const quiet = (await ollamaPanel()).panel;
  assert.deepEqual(quiet.logs.log, [], "progress lines are hidden by default");
  quiet.evaluate('logWarn("visible")');
  assert.deepEqual(quiet.logs.warn.at(-1), "[MyLocalAI] visible", "warnings always print");

  const debug = (await ollamaPanel({}, { debugLogs: "1" })).panel;
  assert.ok(debug.logs.log.some((line) => line.includes("Ollama ready")), "debug logging shows progress lines");
}

// ===================== OLLAMA CAPABILITIES: one rule =====================
{
  const { panel } = await ollamaPanel();
  const caps = (model, show = "null") => JSON.parse(panel.evaluate(`JSON.stringify(detectOllamaModelCaps(${JSON.stringify(model)}, ${show}))`));
  assert.deepEqual(caps("llava:7b"), { vision: true, thinking: false }, "name: vision");
  assert.deepEqual(caps("gemma4:e4b-cloud"), { vision: true, thinking: true }, "name: gemma4 does both");
  assert.deepEqual(caps("deepseek-r1:8b"), { vision: false, thinking: true }, "name: thinking");
  assert.deepEqual(caps("llama3"), { vision: false, thinking: false });
  assert.deepEqual(caps("llama3", '{ capabilities: ["thinking"] }'), { vision: false, thinking: true }, "Ollama's answer wins over the name");
  assert.deepEqual(caps("llava", '{ capabilities: [] }'), { vision: false, thinking: false }, "even when the name suggests vision");
  assert.deepEqual(caps("x", '{ details: { families: ["CLIP"] } }'), { vision: true, thinking: false }, "a CLIP family means vision");
}

// ===================== NANO TOKENS: Chrome's own counter, newest name first =====================
{
  const { panel } = await ollamaPanel();
  const pick = (methods) => panel.evaluate(`nanoMeasureFunction({ ${methods.map((m) => `${m}() {}`).join(", ")} })`);
  assert.equal(pick(["measureContextUsage", "measureInputUsage", "countPromptTokens"]), "measureContextUsage");
  assert.equal(pick(["measureInputUsage", "countPromptTokens"]), "measureInputUsage");
  assert.equal(pick(["countPromptTokens"]), "countPromptTokens");
  assert.equal(pick([]), null, "no counter: Nano decides itself whether the prompt fits");
  assert.equal(panel.evaluate("nanoUsageOf({ inputUsage: 42 })"), 42, "the older inputUsage name is read too");
}
