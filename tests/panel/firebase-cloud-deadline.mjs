// Firebase hybrid edition: a cloud model that never answers must not hang the panel.
// The real Firebase SDK waits 3 minutes for the request and has no timeout at all once the
// stream started, and its "Cloud first" fallback ignores a silent cloud. providers/
// firebase-cloud-deadline.js gives the cloud a deadline for its first text; these tests drive
// the booted panel against a fake SDK whose cloud hangs. Part of tests/structure-checks.mjs.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeFirebaseSdk, firebasePanelOptions, InferenceMode } from "./fake-firebase.mjs";

const SHORT_DEADLINE_MS = 30;

async function hangingCloudPanel({ cloudHangs, deviceStatus = "available", deadlineMs = SHORT_DEADLINE_MS }) {
  const { sdk, calls } = fakeFirebaseSdk({ cloudHangs });
  const panel = bootPanel(firebasePanelOptions(sdk, { firebaseRoute: "prefer-cloud", firebaseCloudSwitch: "on" }, { deviceStatus }));
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  panel.evaluate(`window.MyLocalAIFirebaseCloudDeadline.timing.cloudFirstTextMs = ${deadlineMs}`);
  return { panel, calls };
}

function findAll(element, test, found = []) {
  for (const child of element.children || []) {
    if (test(child)) found.push(child);
    findAll(child, test, found);
  }
  return found;
}
const chips = (panel) => findAll(panel.element("#messages"), (el) => String(el.className).startsWith("msg-source"));
function recordFinalTexts(panel) {
  panel.evaluate(`globalThis.finalTexts = [];
    { const finalize = finalizeMessage; finalizeMessage = (bubble, text, reasoning) => { finalTexts.push(text); return finalize(bubble, text, reasoning); }; }`);
  return () => panel.evaluate("finalTexts.join('\\n')");
}
const chatModes = (calls) => calls.streams.map((call) => call.params.mode);

// ===================== CLOUD FIRST: A SILENT CLOUD → GEMINI NANO ANSWERS =====================
for (const cloudHangs of ["request", "stream"]) {
  const { panel, calls } = await hangingCloudPanel({ cloudHangs });
  const textIn = recordFinalTexts(panel);
  await panel.evaluate('sendMessage("I am a software developer")');
  assert.deepEqual(chatModes(calls), [InferenceMode.PREFER_IN_CLOUD, InferenceMode.ONLY_ON_DEVICE],
    `the cloud ${cloudHangs} hung, so the same message went to Gemini Nano once`);
  assert.ok(calls.hungAborts >= 1, "the hung cloud request was cancelled, not left running");
  assert.match(textIn(), /Hello there/, "Nano's answer is shown");
  assert.equal(panel.evaluate("panelState"), "idle", "and the panel is free again (Stop button gone)");
  const chip = chips(panel).at(-1);
  assert.match(chip.textContent, /On-device · Gemini Nano · cloud too slow/, "the chip says the cloud model did not answer");
  assert.match(chip.title, /gemini-3\.5-flash-lite sent no answer in time/);
  assert.match(panel.evaluate("tokenInfo.textContent"), /Nano \(cloud too slow\)$/, "so does the footer");
  assert.ok(panel.logs.warn.some((line) => /sent no text within/.test(line)), "and the console says why");

  // The answer queue is not blocked: the next message is answered as well.
  await panel.evaluate('sendMessage("And another question")');
  assert.equal(chatModes(calls).at(-1), InferenceMode.ONLY_ON_DEVICE, "the next message is answered too");
  assert.equal(panel.evaluate("panelState"), "idle");
}

// ===================== MEMORY TOOL: A SILENT CLOUD DOES NOT HOLD THE QUEUE =====================
{
  const { panel, calls } = await hangingCloudPanel({ cloudHangs: "request" });
  await panel.evaluate('sendMessage("My name is Asha, please remember it")');
  await until(() => calls.json.length >= 2, "the memory tool's retry on the device");
  assert.deepEqual(calls.json.map((call) => call.params.mode), [InferenceMode.PREFER_IN_CLOUD, InferenceMode.ONLY_ON_DEVICE],
    "the structured-output call gets the same deadline and fallback");
}
{
  // The memory tool must wait longer than the provider's cloud deadline (plus Nano's retry).
  // It used to give up after 30 s, so a slow cloud model was cancelled and nothing was saved.
  const { panel } = await hangingCloudPanel({ cloudHangs: "request", deadlineMs: 60000 });
  const cloudDeadline = panel.evaluate("window.MyLocalAIFirebaseCloudDeadline.timing.cloudFirstTextMs");
  assert.ok(panel.evaluate("MEMORY_TOOL_TIMEOUT_MS") > cloudDeadline,
    "the memory tool outlasts the cloud deadline, so a slow cloud answer is not thrown away");
}
{
  // A silent cloud and no Nano to fall back to: the memory check fails, and the user is told so.
  const { panel, calls } = await hangingCloudPanel({ cloudHangs: "request", deviceStatus: "unavailable" });
  await panel.evaluate('sendMessage("I am a doctor")');
  await until(() => calls.json.length >= 1, "the memory tool call");
  const noteTexts = () => panel.element("#messages").children.filter((c) => c.className === "msg-note").map((c) => c.textContent);
  await until(() => noteTexts().some((t) => /Couldn't check this message for memories/.test(t)), "the memory failure note");
  assert.match(noteTexts().find((t) => /memories/.test(t)), /Nothing was saved/, "a failed memory check is never silent");
}

// ===================== CLOUD FIRST WITHOUT NANO: A CLEAR ERROR, NOT A HANG =====================
{
  const { panel, calls } = await hangingCloudPanel({ cloudHangs: "stream", deviceStatus: "unavailable" });
  const textIn = recordFinalTexts(panel);
  await panel.evaluate('sendMessage("Hello")');
  assert.deepEqual(chatModes(calls), [InferenceMode.PREFER_IN_CLOUD], "nothing to fall back to");
  assert.match(textIn(), /gemini-3\.5-flash-lite sent no answer within \d+ seconds/, "the user is told the cloud did not answer");
  assert.match(textIn(), /Gemini Nano is not ready on this device/, "and why Nano did not step in");
  assert.equal(panel.evaluate("panelState"), "idle", "the panel is usable again");
}

// ===================== STOP WHILE THE CLOUD IS SILENT =====================
{
  // A long deadline, so only Stop can end the request.
  const { panel, calls } = await hangingCloudPanel({ cloudHangs: "stream", deadlineMs: 60000 });
  const sending = panel.evaluate('sendMessage("Hello")');
  await until(() => calls.streams.length === 1 && calls.hungAborts === 0, "the hung cloud request");
  panel.evaluate("stopGeneration()");
  await sending;
  assert.equal(calls.hungAborts, 1, "Stop cancels the hung request");
  assert.deepEqual(chatModes(calls), [InferenceMode.PREFER_IN_CLOUD], "and does not ask Nano instead");
  assert.equal(panel.evaluate("panelState"), "idle");
}

// ===================== A FAST CLOUD IS LEFT ALONE =====================
{
  const { sdk, calls } = fakeFirebaseSdk();
  const panel = bootPanel(firebasePanelOptions(sdk, { firebaseRoute: "prefer-cloud", firebaseCloudSwitch: "on" }));
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  panel.evaluate(`window.MyLocalAIFirebaseCloudDeadline.timing.cloudFirstTextMs = ${SHORT_DEADLINE_MS}`);
  await panel.evaluate('sendMessage("Hi")');
  await new Promise((resolve) => setTimeout(resolve, SHORT_DEADLINE_MS * 3));
  assert.deepEqual(chatModes(calls), [InferenceMode.PREFER_IN_CLOUD], "one request, no retry");
  assert.match(chips(panel).at(-1).textContent, /Cloud · gemini-3\.5-flash-lite/, "answered by the cloud");
  assert.equal(panel.logs.warn.some((line) => /Gemini Nano answers instead/.test(line)), false, "the deadline did not fire late");
}

// ===================== THE DEFAULT WAIT IS ONE MINUTE =====================
// Cold cloud models can take well over 20 s to start; a shorter default sent good answers to Nano.
{
  const { sdk } = fakeFirebaseSdk();
  const panel = bootPanel(firebasePanelOptions(sdk, { firebaseRoute: "prefer-cloud", firebaseCloudSwitch: "on" }));
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  assert.equal(panel.evaluate("window.MyLocalAIFirebaseCloudDeadline.timing.cloudFirstTextMs"), 60000,
    "the cloud gets 60 seconds to show its first text");
}

// ===================== THE CLOUD GOES QUIET HALF-WAY =====================
// Seen with gemini-4-hydrogen: some text, then nothing, and the panel stayed on "generating".
// With or without Nano ready, the cut-off answer is kept rather than replaced.
for (const deviceStatus of ["available", "unavailable"]) {
  const { sdk, calls } = fakeFirebaseSdk({ cloudHangs: "midway" });
  const panel = bootPanel(firebasePanelOptions(sdk, { firebaseRoute: "prefer-cloud", firebaseCloudSwitch: "on" }, { deviceStatus }));
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  panel.evaluate("window.MyLocalAIFirebaseCloudDeadline.timing.cloudSilenceMs = 30");
  const textIn = recordFinalTexts(panel);
  await panel.evaluate('sendMessage("how to install it")');
  assert.equal(calls.streams.length, 1, `Nano ${deviceStatus}: one request; Nano is not asked to start over`);
  assert.equal(calls.hungAborts, 1, "the quiet stream is cancelled, not left open");
  assert.match(textIn(), /^To install it, /, "the text already shown is kept");
  assert.match(textIn(), /stopped sending text for 1 seconds, so this answer is cut off/, "and marked as cut off");
  assert.match(chips(panel).at(-1).textContent, /Cloud · .+ · cut off/, "the chip says so too");
  assert.equal(panel.evaluate("panelState"), "idle", "the panel is free again without pressing Stop");
  assert.ok(panel.logs.warn.some((line) => /stopped sending text/.test(line)), "and the console says why");

  await panel.evaluate('sendMessage("And another question")');
  assert.equal(calls.streams.length, 2, "the next message is answered too");
  assert.equal(panel.evaluate("panelState"), "idle");
}
