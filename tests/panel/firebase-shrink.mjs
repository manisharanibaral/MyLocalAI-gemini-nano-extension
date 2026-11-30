// Firebase hybrid edition: a page too long for Nano is first summarised on the device by Chrome's
// Summarizer API (providers/firebase-shrink.js), so it can stay private. Runs the real provider
// files in the booted panel against the fake Firebase SDK and a fake Summarizer.
// Part of tests/structure-checks.mjs.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeFirebaseSdk, firebasePanelOptions, InferenceMode } from "./fake-firebase.mjs";

// Longer than Nano's window at the router's 3 characters per token, with the sidebar's
// "User Question:" marker, as a message with selected text or a page looks.
const LONG_PAGE = "The quarterly report covers revenue, hiring and risks.\n".repeat(600);
const PAGE_MESSAGE = `${LONG_PAGE}\nUser Question:\nWhat are the risks?`;

// status: what Summarizer.availability() answers. summary: what each summarize() call returns.
function fakeSummarizer({ status = "available", summary = "- Revenue grew\n- Hiring slowed", fail = false } = {}) {
  const calls = { created: [], summarized: [], destroyed: 0 };
  const Summarizer = {
    availability: async () => status,
    async create(options) {
      calls.created.push({ type: options.type, sharedContext: options.sharedContext });
      return {
        inputQuota: 4000,
        async summarize(text) {
          if (fail) throw new Error("model crashed");
          calls.summarized.push(text.length);
          return summary;
        },
        destroy: () => { calls.destroyed += 1; },
      };
    },
  };
  return { Summarizer, calls };
}

async function panelWith({ route, summarizer }) {
  const { sdk, calls } = fakeFirebaseSdk();
  const options = firebasePanelOptions(sdk, { firebaseRoute: route });
  if (summarizer) options.globals.Summarizer = summarizer.Summarizer;
  const panel = bootPanel(options);
  await until(() => panel.evaluate("activeBackend") === "firebase", "the Firebase provider");
  return { panel, calls };
}

const lastChip = (panel) => {
  const found = [];
  const walk = (el) => (el.children || []).forEach((c) => { if (String(c.className).startsWith("msg-source")) found.push(c); walk(c); });
  walk(panel.element("#messages"));
  return found.at(-1);
};
const lastPrompt = (calls) => JSON.stringify(calls.streams.at(-1).request);

// ===================== ON-DEVICE FIRST: SUMMARISED, STAYS ON THE DEVICE =====================
{
  const summarizer = fakeSummarizer();
  const { panel, calls } = await panelWith({ route: "prefer-device", summarizer });
  await panel.evaluate(`sendMessage(${JSON.stringify(PAGE_MESSAGE)})`);

  assert.ok(summarizer.calls.summarized.length > 1, "a page longer than one Summarizer input is summarised in chunks");
  assert.match(summarizer.calls.created[0].sharedContext, /What are the risks\?/, "the Summarizer knows what the user will ask");
  assert.equal(summarizer.calls.destroyed, 1, "the Summarizer is released after use");
  assert.equal(calls.streams.at(-1).params.mode, InferenceMode.PREFER_ON_DEVICE, "the summarised page stays on the device's route");
  assert.match(lastPrompt(calls), /Revenue grew/, "Nano reads the summary");
  assert.doesNotMatch(lastPrompt(calls), /quarterly report covers/, "not the full page");
  assert.match(lastPrompt(calls), /What are the risks\?/, "and the user's own question, unchanged");
  assert.match(lastChip(panel).textContent, /On-device · Gemini Nano · summarized on device/, "the chip says what happened");
}

// ===================== ON-DEVICE ONLY: ANSWERED INSTEAD OF REFUSED =====================
{
  const { panel, calls } = await panelWith({ route: "device", summarizer: fakeSummarizer() });
  await panel.evaluate(`sendMessage(${JSON.stringify(PAGE_MESSAGE)})`);
  assert.equal(calls.streams.at(-1)?.params.mode, InferenceMode.ONLY_ON_DEVICE, "a long page is answered on the device instead of refused");
}

// ===================== NO SUMMARIZER, OR IT FAILS: AS BEFORE (CLOUD) =====================
for (const summarizer of [null, fakeSummarizer({ status: "unavailable" }), fakeSummarizer({ fail: true })]) {
  const { panel, calls } = await panelWith({ route: "prefer-device", summarizer });
  await panel.evaluate(`sendMessage(${JSON.stringify(PAGE_MESSAGE)})`);
  assert.equal(calls.streams.at(-1).params.mode, InferenceMode.ONLY_IN_CLOUD, "without a usable Summarizer the long page goes to the cloud as before");
  assert.match(lastChip(panel).textContent, /too long for on-device/);
}

// ===================== SUMMARY STILL TOO LONG: CLOUD =====================
{
  const summarizer = fakeSummarizer({ summary: "long summary ".repeat(800) });
  const { panel, calls } = await panelWith({ route: "prefer-device", summarizer });
  await panel.evaluate(`sendMessage(${JSON.stringify(PAGE_MESSAGE)})`);
  assert.equal(calls.streams.at(-1).params.mode, InferenceMode.ONLY_IN_CLOUD, "a summary that still does not fit is not forced onto Nano");
  assert.match(lastPrompt(calls), /quarterly report covers/, "the cloud gets the full page, not the summary");
}

// ===================== CLOUD FIRST AND TYPED TEXT ARE NOT TOUCHED =====================
{
  const summarizer = fakeSummarizer();
  const { panel } = await panelWith({ route: "prefer-cloud", summarizer });
  await panel.evaluate(`sendMessage(${JSON.stringify(PAGE_MESSAGE)})`);
  assert.equal(summarizer.calls.created.length, 0, "\"Cloud first\" sends the page to the cloud without a slow on-device summary");
}
{
  const summarizer = fakeSummarizer();
  const { panel } = await panelWith({ route: "prefer-device", summarizer });
  await panel.evaluate(`sendMessage(${JSON.stringify(LONG_PAGE)})`); // no marker: all of it was typed
  assert.equal(summarizer.calls.created.length, 0, "the user's own long typed text is never rewritten");
}
