// Firebase hybrid: the "Thinking" setting reaches a cloud request only for thinkingLevel models,
// and every token count names its kind (cloud = exact, estimate = approximate, none = nothing).
// Like the other firebase checks, this loads the provider files in a vm; no browser, no SDK.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

// A fake page: localStorage is the Map, and the settings card is absent (no DOM needed).
function fakeSandbox(stored = new Map()) {
  return {
    window: {},
    console,
    localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    document: { getElementById: () => null },
  };
}

// Loads the helpers in the order sidebar.html does, then the backend, and returns the provider.
function loadProvider(sandbox) {
  for (const file of [
    "providers/firebase-prompt.js", "providers/firebase-settings.js", "providers/firebase-routing.js",
    "providers/firebase-shrink.js", "providers/firebase-help.js", "providers/firebase-cloud-deadline.js",
    "providers/firebase-device.js", "providers/firebase-background-download.js", "providers/firebase-model-cache.js", "providers/firebase-backend.js",
  ]) {
    vm.runInNewContext(read(file), sandbox);
  }
  return sandbox.window.MYLOCALAI_PROVIDERS.firebase;
}

const FLASH_LITE = "gemini-3.5-flash-lite"; // the "Fast" cloud model
const HYDROGEN = "gemini-4-hydrogen";       // the "Frontier" cloud model

// ===== Thinking: which requests get a thinkingConfig =====
{
  const sandbox = fakeSandbox();
  vm.runInNewContext(read("providers/firebase-settings.js"), sandbox);
  const { thinkingConfigFor, THINKING_CHOICES } = sandbox.window.MyLocalAIFirebaseSettings;

  assert.equal(thinkingConfigFor(FLASH_LITE, "default"), null, "Model default sends no thinkingConfig");
  // Objects made inside the vm have another realm's prototype, so compare plain copies.
  assert.deepEqual({ ...thinkingConfigFor(FLASH_LITE, "low") }, { thinkingLevel: "LOW" });
  assert.deepEqual({ ...thinkingConfigFor(FLASH_LITE, "medium") }, { thinkingLevel: "MEDIUM" });
  assert.deepEqual({ ...thinkingConfigFor(HYDROGEN, "high") }, { thinkingLevel: "HIGH" }, "the Gemini 4 model takes thinkingLevel too");
  assert.equal(thinkingConfigFor("gemini-2.5-flash", "high"), null, "Gemini 2.5 takes thinkingBudget, which this setting does not send");
  assert.equal(thinkingConfigFor("gemini-2.5-pro", "low"), null, "a Remote Config name for a 2.5 model gets no thinking setting");
  assert.equal(Object.values(THINKING_CHOICES).some((c) => c.level === "MINIMAL"), false, "MINIMAL is not offered: it is a 400 on the Gemini 4 models");
  assert.equal(thinkingConfigFor("gemini-3-pro-preview", "medium"), null, "Gemini 3 Pro has no MEDIUM, so it gets the model default");
  assert.deepEqual({ ...thinkingConfigFor("gemini-3-pro-preview", "high") }, { thinkingLevel: "HIGH" }, "its other levels still go through");
  assert.equal(thinkingConfigFor(undefined, "high"), null, "no model name, no thinking setting");
  assert.deepEqual(Object.keys(THINKING_CHOICES), ["default", "low", "medium", "high"], "the Settings select offers exactly these");
}

// ===== Thinking: the saved choice is validated, so a bad value falls back to the default =====
{
  const saved = fakeSandbox(new Map([["firebaseThinking", "high"]]));
  vm.runInNewContext(read("providers/firebase-settings.js"), saved);
  assert.equal(saved.window.MyLocalAIFirebaseSettings.currentThinking(), "high", "a saved choice is read back");

  const unknown = fakeSandbox(new Map([["firebaseThinking", "ultra"]]));
  vm.runInNewContext(read("providers/firebase-settings.js"), unknown);
  assert.equal(unknown.window.MyLocalAIFirebaseSettings.currentThinking(), "default", "an unknown saved value is ignored");
}

// ===== Thinking: the cloud request carries it, the memory tool's JSON call does not =====
{
  const stored = new Map([["firebaseThinking", "high"]]);
  const provider = loadProvider(fakeSandbox(stored));
  const config = provider.cloudGenerationConfig({ temperature: 0.5, topK: 3, maxOutputTokens: 400 }, FLASH_LITE);
  assert.deepEqual({ ...config.thinkingConfig }, { thinkingLevel: "HIGH" }, "the chat's cloud request thinks at the chosen level");
  assert.equal(config.maxOutputTokens, 400 + 2048, "thinking gets an allowance on top of the answer-length cap");

  const twoAndHalf = provider.cloudGenerationConfig({ temperature: 0.5, topK: 3, maxOutputTokens: null }, "gemini-2.5-flash");
  assert.equal("thinkingConfig" in twoAndHalf, false, "a 2.5 model gets no thinkingConfig");
  const noThinking = provider.cloudGenerationConfig({ temperature: 0.5, topK: 3, maxOutputTokens: 400 }, "gemini-2.5-flash");
  assert.equal(noThinking.maxOutputTokens, 400, "no thinking, no allowance");
  // The memory tool's JSON call is checked by running it in tests/panel/firebase-hybrid.mjs.
}

// ===== Token counts: each kind is named, and only an estimate carries the approximate sign =====
{
  const sandbox = fakeSandbox();
  vm.runInNewContext(read("providers/firebase-routing.js"), sandbox);
  const routing = sandbox.window.MyLocalAIFirebaseRouting;
  const { TOKEN_USE, APPROX_SIGN } = routing;
  assert.equal(APPROX_SIGN, "≈");

  const cloudUsage = { totalTokenCount: 128, promptTokenCount: 120, candidatesTokenCount: 8 };
  const exact = routing.tokenUseSummary("ignored prompt", cloudUsage);
  assert.equal(exact.kind, TOKEN_USE.cloud, "cloud usage is the exact kind");
  assert.equal(routing.formatTokenUse(exact), "120 in · 8 out tokens", "exact counts carry no approximate sign");
  assert.equal(routing.describeTokenUse("ignored prompt", cloudUsage), "120 in · 8 out (cloud count)", "the debug panel keeps its wording");

  const estimated = routing.tokenUseSummary("abcd".repeat(300), null);
  assert.equal(estimated.kind, TOKEN_USE.estimate, "without cloud usage the input is an estimate");
  assert.equal(estimated.inTokens, 400, "1,200 characters at 3 per token");
  assert.equal(estimated.outTokens, null, "the output of an on-device answer is not counted");
  assert.equal(routing.formatTokenUse(estimated), "≈400 in tokens", "an estimate is marked with the approximate sign");
  assert.equal(routing.describeTokenUse("abcd".repeat(300), null), "≈400 in (estimate)");
  const withSystem = routing.tokenUseSummary("abcd".repeat(300), null, { systemPrompt: "abc".repeat(100) });
  assert.equal(withSystem.inTokens, 500, "the system prompt (memories, identity) is counted too");
  assert.equal(routing.describeTokenUse("abcd".repeat(300), null, { inCloud: true }), "≈400 in (estimate, cloud sent no count)",
    "a cloud answer without usageMetadata says why it is an estimate");

  assert.equal(routing.formatTokenUse({ kind: TOKEN_USE.none }), "", "no answer yet, nothing to show");
  assert.equal(routing.describeTokenUse("", null).startsWith(APPROX_SIGN), true, "an empty estimate is still marked");

  const missingOut = routing.tokenUseSummary("x", { totalTokenCount: 5, promptTokenCount: 4 });
  assert.equal(routing.formatTokenUse(missingOut), "4 in · ? out tokens", "a missing count shows ?, never 0");

  const tooLong = routing.tooLongForDeviceMessage({ promptText: "abcd".repeat(4000), systemPrompt: "" });
  assert.match(tooLong, /\(≈5,334 tokens/, "the too-long message marks its estimate");
  assert.equal(/\(~/.test(tooLong), false, "the old tilde is gone");
}

console.log("Firebase thinking and token checks passed");
