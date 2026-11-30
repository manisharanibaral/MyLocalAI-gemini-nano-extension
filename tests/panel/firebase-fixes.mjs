// Firebase hybrid fixes, run in the booted panel: a failed background Gemini Nano download is
// tried again on the next message, and a request that fails before it answers clears the footer
// and debug panel's view of the previous answer. Part of tests/structure-checks.mjs.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeFirebaseSdk, firebasePanelOptions } from "./fake-firebase.mjs";

// Longer than on-device Gemini Nano's 9,216-token window, at the router's 3 characters per token.
const LONG_DOCUMENT = "The quarterly report covers revenue, hiring and risks. ".repeat(600);

async function bootFirebase(options) {
  const panel = bootPanel(options);
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  return panel;
}

// ===================== A FAILED BACKGROUND DOWNLOAD IS TRIED AGAIN =====================
// Before: the download stuck at "downloading", so no later message ever retried it.
{
  const { sdk, calls } = fakeFirebaseSdk({ deviceDownloadFails: true });
  const panel = await bootFirebase(firebasePanelOptions(sdk,
    { firebaseRoute: "prefer-cloud", firebaseCloudSwitch: "on" },
    { deviceStatus: "downloadable", userActivation: true }));

  await panel.evaluate('sendMessage("Hi there")');
  await until(() => calls.downloadAttempts === 1, "the first background download attempt");

  await panel.evaluate('sendMessage("Hello again")');
  await until(() => calls.downloadAttempts === 2, "a failed download is tried again on the next message");
  const failures = panel.logs.warn.filter((line) => line.includes("Background Gemini Nano download failed"));
  assert.ok(failures.length >= 2, "each failed attempt is logged, not swallowed");
}
console.log("Firebase background download retry checks passed");

// ===================== A FAILED REQUEST CLEARS THE PREVIOUS ANSWER'S SOURCE =====================
// "On-device only" refuses a message too long for Nano before it answers. Before the fix, the
// footer and the debug panel still showed the earlier answer's Nano label next to that failure.
{
  const { sdk } = fakeFirebaseSdk();
  const panel = await bootFirebase(firebasePanelOptions(sdk, { firebaseRoute: "device" }));

  await panel.evaluate('sendMessage("Hi there")');
  await until(() => panel.evaluate("MYLOCALAI_PROVIDERS.firebase.statusLine(2)").includes("Nano"),
    "the short answer's footer names Gemini Nano");

  await panel.evaluate(`sendMessage(${JSON.stringify(LONG_DOCUMENT)})`);
  await until(() => panel.evaluate("MYLOCALAI_PROVIDERS.firebase.debugRows()[0][1]").startsWith("no answer yet"),
    "the failed request's debug panel shows no answer");
  assert.equal(panel.evaluate("MYLOCALAI_PROVIDERS.firebase.statusLine(2)").includes("Nano"), false,
    "the footer does not carry the previous answer's source");
}
console.log("Firebase answer info reset checks passed");
