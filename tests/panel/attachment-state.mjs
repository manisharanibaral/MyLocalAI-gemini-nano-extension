// The pending-image state (attachmentSource in core/state.js): "none" | "auto" | "user".
// Invariants checked here against the booted panel:
//   I1  attachmentSource is "none" exactly when no image is pending.
//   I2  attachedPage, when set, has one part per pending image.
//   I3  an automatic screenshot never replaces the user's own images or lands during a page
//       capture, even when either starts while the screenshot is still being taken.
// I3 failed before the source was re-checked in setAttachedImages: both races below replaced
// the user's image (or filled the prompt bar mid-capture) with the automatic screenshot.
// Part of tests/structure-checks.mjs.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeOllama } from "./fake-models.mjs";

const AUTO_IMAGE = "data:image/jpeg;base64,QVVUTw==";
const USER_IMAGE = "data:image/jpeg;base64,VVNFUg==";

// An Ollama model with vision and site access granted. Each tab screenshot waits until the test
// calls release(i) for the i-th one taken (the panel's own boot may take one first), so a test
// can finish them in any order.
async function panelWithSlowScreenshot() {
  const pendingShots = [];
  const chrome = {
    permissions: { contains: async () => true, request: async () => true },
    tabs: {
      query: async () => [{ id: 1, windowId: 1, url: "https://example.com/a", title: "A" }],
      captureVisibleTab: () => new Promise((resolve) => pendingShots.push(resolve)),
    },
  };
  const ollama = fakeOllama({ capabilities: ["vision"] });
  const panel = bootPanel({ globals: { fetch: ollama.fetch, chrome, atob } });
  await until(() => panel.evaluate("activeBackend") === "ollama", "the Ollama backend");
  panel.evaluate("compressImageDataUrl = async (url) => url"); // no canvas in Node
  panel.evaluate('tabScreenshotSelect.value = "follow"');
  // Starts an automatic screenshot and waits until it is blocked on the capture itself.
  // Wrapped in an object: returning the promise itself would make the caller wait for it.
  const startAuto = async () => {
    const shotsBefore = pendingShots.length;
    const running = panel.evaluate('refreshAutoScreenshot("open")');
    await until(() => pendingShots.length > shotsBefore, "the tab screenshot to start");
    return { running, shot: shotsBefore }; // shot: this run's index for release()
  };
  const release = (index = pendingShots.length - 1, image = AUTO_IMAGE) => pendingShots[index](image);
  return { panel, startAuto, release };
}

function assertConsistent(panel) {
  const source = panel.evaluate("attachmentSource");
  const count = panel.evaluate("attachedImages.length");
  assert.equal(source === "none", count === 0, `I1: source "${source}" with ${count} images`);
  const parts = panel.evaluate("attachedPage && attachedPage.parts.length");
  if (parts !== null) assert.equal(parts, count, "I2: one page part per pending image");
}

// ===================== AN AUTOMATIC SCREENSHOT FILLS AN EMPTY PROMPT BAR =====================
{
  const { panel, startAuto, release } = await panelWithSlowScreenshot();
  const { running } = await startAuto();
  release();
  await running;
  assert.equal(panel.evaluate("attachmentSource"), "auto");
  assert.equal(panel.evaluate("hasAutoScreenshotPending()"), true);
  assertConsistent(panel);
}

// ===================== I3: THE USER'S IMAGE ARRIVES WHILE THE SCREENSHOT IS TAKEN =====================
{
  const { panel, startAuto, release } = await panelWithSlowScreenshot();
  const { running } = await startAuto();
  panel.evaluate(`setAttachedImages(["${USER_IMAGE}"], "Mine")`);
  release();
  await running;
  assert.deepEqual([...panel.evaluate("attachedImages")], ["VVNFUg=="], "the user's image stays");
  assert.equal(panel.evaluate("attachmentSource"), "user");
  assertConsistent(panel);
}

// ===================== I3: A PAGE CAPTURE STARTS WHILE THE SCREENSHOT IS TAKEN =====================
{
  const { panel, startAuto, release } = await panelWithSlowScreenshot();
  const { running } = await startAuto();
  panel.evaluate('setPanelState("capturing"); pageCapture = { cancel: new AbortController(), stop: new AbortController() }');
  release();
  await running;
  assert.equal(panel.evaluate("attachedImages.length"), 0, "the capture keeps the prompt bar to itself");
  assert.equal(panel.evaluate("attachmentSource"), "none");
  panel.evaluate("endPageCapture()");
}

// ===================== I1/I2: PAGE PARTS, REMOVAL AND CLEARING =====================
{
  const { panel } = await panelWithSlowScreenshot();
  panel.evaluate(`setAttachedImages(["${USER_IMAGE}", "${USER_IMAGE}", "${USER_IMAGE}"], "Page",
    { note: "n", page: { title: "A", parts: [1, 2, 3], captured: 3, total: 3, stopped: false } })`);
  assertConsistent(panel);
  panel.evaluate("removeAttachedImage(1)");
  assert.deepEqual([...panel.evaluate("attachedPage.parts")], [1, 3]);
  assert.equal(panel.evaluate("attachmentSource"), "user", "a trimmed set is the user's choice");
  assertConsistent(panel);
  panel.evaluate("clearAttachedImage()");
  assert.equal(panel.evaluate("attachedPage"), null);
  assertConsistent(panel);
}

// ===================== A USER'S TRIM IS NEVER REPLACED BY THE NEXT AUTOMATIC SCREENSHOT =====================
{
  const { panel, startAuto, release } = await panelWithSlowScreenshot();
  panel.evaluate(`setAttachedImages(["${AUTO_IMAGE}", "${AUTO_IMAGE}"], "Auto pair", { source: "auto" })`);
  panel.evaluate("removeAttachedImage(0)");
  await panel.evaluate('refreshAutoScreenshot("open")'); // returns at once: mayAttachAutoScreenshot() is false
  assert.equal(panel.evaluate("attachmentSource"), "user");
  assert.equal(panel.evaluate("attachedImages.length"), 1);
}

// ===================== I3: AN OLDER SCREENSHOT FINISHING LATE DOESN'T REPLACE A NEWER ONE =====================
{
  const { panel, startAuto, release } = await panelWithSlowScreenshot();
  const older = await startAuto();
  const newer = await startAuto();
  release(newer.shot, "data:image/jpeg;base64,TkVX");
  await newer.running;
  release(older.shot, "data:image/jpeg;base64,T0xE");
  await older.running;
  assert.deepEqual([...panel.evaluate("attachedImages")], ["TkVX"], "the newest screenshot stays");
  assertConsistent(panel);
}

// ===================== THE TRANSITION TABLE REFUSES user -> auto =====================
{
  const { panel } = await panelWithSlowScreenshot();
  panel.evaluate(`setAttachedImages(["${USER_IMAGE}"], "Mine")`);
  panel.evaluate(`setAttachedImages(["${AUTO_IMAGE}"], "Auto", { source: "auto" })`);
  assert.deepEqual([...panel.evaluate("attachedImages")], ["VVNFUg=="]);
  assert.equal(panel.evaluate("attachmentSource"), "user");
}

console.log("Attachment state checks passed");
