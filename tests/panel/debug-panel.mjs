// The debug panel (sidebar/ui/debug-panel.js), run against the booted panel.
// Part of tests/structure-checks.mjs. It must follow the two state machines live and, in the
// Firebase hybrid edition, show where each answer ran (the demo's on-device → cloud switch).
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeNano } from "./fake-models.mjs";
import { fakeFirebaseSdk, firebasePanelOptions } from "./fake-firebase.mjs";

const box = (panel) => panel.element("#debug-panel");
const isShown = (panel) => !box(panel).classList.contains("hidden");
const rows = (panel) => Object.fromEntries(box(panel).children.map((row) => [row.children[0].textContent, row.children[1].textContent]));

function turnOn(panel, on = true) {
  const toggle = panel.element("#debug-panel-switch");
  toggle.checked = on;
  toggle.fire("change");
}

// ===================== OFF BY DEFAULT, THEN LIVE =====================
{
  const nano = fakeNano({ answer: ["Thinking about it"], waitForStop: true });
  const panel = bootPanel({ globals: { LanguageModel: nano.LanguageModel } });
  await until(() => panel.evaluate("activeBackend") === "nano", "the Nano backend");
  assert.equal(isShown(panel), false, "the debug panel is off until the user turns it on");

  turnOn(panel);
  assert.equal(isShown(panel), true);
  assert.equal(panel.evaluate('localStorage.getItem("debugPanel")'), "1", "the choice is remembered");
  assert.deepEqual(Object.keys(rows(panel)), ["AI", "Model", "Panel", "Tokens", "Memory"]);
  assert.equal(rows(panel).AI, "Gemini Nano · on-device");
  assert.equal(rows(panel).Model, "ready");
  assert.equal(rows(panel).Panel, "idle");

  const sending = panel.evaluate('sendMessage("hello")');
  await until(() => nano.streaming > 0, "the answer to start");
  assert.equal(rows(panel).Panel, "generating", "it shows the answer streaming while it happens");
  panel.evaluate("stopGeneration()");
  await sending;
  assert.equal(rows(panel).Panel, "idle", "and the panel going back to idle");
  assert.match(rows(panel).Tokens, /tokens/, "token use is the footer's own count");
  assert.equal(rows(panel).Memory, "skipped · not about the user", "it shows why the memory check did nothing");

  turnOn(panel, false);
  assert.equal(isShown(panel), false);
  assert.equal(panel.evaluate('localStorage.getItem("debugPanel")'), "0");
}

// ===================== REMEMBERED ACROSS PANELS =====================
{
  const panel = bootPanel({ globals: { LanguageModel: fakeNano().LanguageModel }, storage: { debugPanel: "1" } });
  await until(() => panel.evaluate("activeBackend") === "nano", "the Nano backend");
  assert.equal(isShown(panel), true, "a panel opened later starts with it on");
  assert.equal(panel.element("#debug-panel-switch").checked, true);
}

// ===================== FIREBASE HYBRID: ON-DEVICE → CLOUD, LIVE =====================
{
  const { sdk } = fakeFirebaseSdk();
  const options = firebasePanelOptions(sdk, { firebaseRoute: "prefer-device", debugPanel: "1" });
  const panel = bootPanel(options);
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  assert.match(rows(panel).AI, /no answer yet/);
  assert.equal(rows(panel).Route, "On-device · cloud fallback", "the provider adds its route");

  await panel.evaluate('sendMessage("Hi there")');
  assert.match(rows(panel).AI, /On-device · Gemini Nano/);
  assert.match(rows(panel).Tokens, /^≈\d+ in \(estimate\)$/, "Nano's token use is an estimate, marked with ≈");

  await panel.evaluate(`sendMessage(${JSON.stringify("A long report. ".repeat(2500))})`);
  assert.match(rows(panel).AI, /Cloud · .* too long for on-device/, "the switch to the cloud shows up, with the reason");
  assert.equal(rows(panel).Tokens, "120 in · 8 out (cloud count)", "the cloud's own token count");
  assert.deepEqual(Object.keys(rows(panel)), ["AI", "Model", "Panel", "Tokens", "Memory", "Route"], "provider rows keep the sidebar's order");
}
