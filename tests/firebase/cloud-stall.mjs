// A cloud stream that sends some text and then goes quiet must not hang the answer for ever.
// The Firebase SDK has no timeout once the response headers arrived, and the first-text deadline
// used to switch off at the first piece of text, so only Stop could end such an answer.
// Part of tests/firebase-checks.mjs: runs providers/firebase-cloud-deadline.js and
// providers/firebase-routing.js in a vm. The panel behaviour is in tests/panel/firebase-cloud-deadline.mjs.
import assert from "node:assert/strict";
import vm from "node:vm";
import { read } from "../helpers/sources.mjs";

const sandbox = { window: {}, console: { ...console, warn: () => { } }, setTimeout, clearTimeout, AbortController, DOMException };
vm.runInNewContext(read("providers/firebase-routing.js"), sandbox);
vm.runInNewContext(read("providers/firebase-cloud-deadline.js"), sandbox);
const deadline = sandbox.window.MyLocalAIFirebaseCloudDeadline;
const routing = sandbox.window.MyLocalAIFirebaseRouting;
const { DEADLINE } = deadline;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A live stream is always given half a minute between pieces of text.
assert.equal(deadline.timing.cloudSilenceMs, 30000, "the default silence limit is 30 seconds");

// ===== The state machine: answering → stalled after silence, and only from answering =====
{
  const watch = deadline.startFirstTextDeadline(null, 1000, 20);
  watch.noteText({ text: "To install" });
  assert.equal(watch.state(), DEADLINE.answering);
  await wait(50);
  assert.equal(watch.state(), DEADLINE.stalled, "no new text for the silence limit: stalled");
  assert.equal(watch.signal.aborted, true, "a stalled attempt is aborted, so readStream stops waiting");
  assert.equal(watch.partial().text, "To install", "and the text so far is kept");
  watch.noteText({ text: "late" });
  assert.equal(watch.state(), DEADLINE.stalled, "late text cannot undo a stall");
  assert.equal(watch.partial().text, "To install");
  watch.finish(); watch.fail(); watch.release();
  assert.equal(watch.state(), DEADLINE.stalled, "stalled is final");
}
{
  // Text that keeps coming restarts the silence timer, so a slow but live stream is never cut off.
  const watch = deadline.startFirstTextDeadline(null, 1000, 40);
  for (let i = 0; i < 6; i += 1) { watch.noteText({ text: `piece ${i}` }); await wait(15); }
  assert.equal(watch.state(), DEADLINE.answering, "90 ms of steady text with a 40 ms limit is not a stall");
  watch.finish(); watch.release();
  await wait(60);
  assert.equal(watch.state(), DEADLINE.finished, "release() clears the silence timer after a finished answer");
  assert.equal(watch.signal.aborted, false);
}
{
  // Silence before any text is the first-text deadline's job, not a stall.
  const watch = deadline.startFirstTextDeadline(null, 10, 1000);
  await wait(30);
  assert.equal(watch.state(), DEADLINE.timedOut);
  watch.release();
}

// ===== Every way an attempt ends is its own state =====
{
  // The full move table: only waiting and answering can move, and only to the listed states.
  const ends = [DEADLINE.finished, DEADLINE.timedOut, DEADLINE.stalled, DEADLINE.failed, DEADLINE.failedMidAnswer, DEADLINE.stopped];
  assert.equal(Object.keys(DEADLINE).length, 8, "waiting, answering and six end states");
  for (const end of ends) assert.ok(Object.values(DEADLINE).includes(end));

  const failsEarly = deadline.startFirstTextDeadline(null, 1000, 1000);
  failsEarly.fail(); failsEarly.release();
  assert.equal(failsEarly.state(), DEADLINE.failed, "an error before any text is failed");

  const failsLate = deadline.startFirstTextDeadline(null, 1000, 1000);
  failsLate.noteText({ text: "To" }); failsLate.fail(); failsLate.release();
  assert.equal(failsLate.state(), DEADLINE.failedMidAnswer, "an error after some text is failed-mid-answer");

  const user = new AbortController();
  const stoppedLate = deadline.startFirstTextDeadline(user.signal, 1000, 1000);
  stoppedLate.noteText({ text: "To" });
  user.abort();
  assert.equal(stoppedLate.state(), DEADLINE.stopped, "Stop during an answer is stopped, not answering");
  stoppedLate.fail(); stoppedLate.release();
  assert.equal(stoppedLate.state(), DEADLINE.stopped, "and a later error does not change it");
}
{
  // The deadline reads FALLBACK from firebase-routing.js at load time, so routing must load first.
  const html = read("sidebar.html");
  assert.ok(html.indexOf('src="providers/firebase-routing.js"') < html.indexOf('src="providers/firebase-cloud-deadline.js"'),
    "firebase-routing.js loads before firebase-cloud-deadline.js");
}

// ===== runWithCloudDeadline keeps a stalled answer and does not ask Nano =====
// The script that proved the bug: two pieces of text, then a stream that never ends.
function stallingStream() {
  return { [Symbol.asyncIterator]: async function* () { yield "I can't see "; yield "the steps"; await new Promise(() => { }); } };
}
for (const modeKey of ["PREFER_IN_CLOUD", "ONLY_IN_CLOUD"]) {
  deadline.timing.cloudFirstTextMs = 1000;
  deadline.timing.cloudSilenceMs = 20;
  let askedNano = false;
  const run = deadline.runWithCloudDeadline({
    modeKey, signal: new AbortController().signal, deviceReady: () => true, cloudModelName: "gemini-4-hydrogen",
    attempt: async (signal, noteText) => {
      const answer = { text: "" };
      await deadline.readStream(stallingStream(), signal, (piece) => { answer.text += piece; noteText(answer); });
      return answer;
    },
    retryOnDevice: async () => { askedNano = true; return { text: "nano" }; },
  });
  const outcome = await Promise.race([run, wait(500).then(() => "STILL STUCK")]);
  assert.notEqual(outcome, "STILL STUCK", `${modeKey}: a stream that went quiet half-way ends on its own`);
  assert.equal(outcome.fallback, routing.FALLBACK.stalled);
  assert.equal(outcome.result.text, "I can't see the steps", "the text the user already saw is the answer");
  assert.equal(askedNano, false, "Nano is not asked: the user already sees the cloud's answer");
}
deadline.timing.cloudFirstTextMs = 60000;
deadline.timing.cloudSilenceMs = 30000;

// ===== What the user sees: a note on the text, a chip and a reason =====
const { FALLBACK } = routing;
assert.equal(deadline.cutOffNote(FALLBACK.none, "gemini-4-hydrogen"), "", "a complete answer gets no note");
assert.equal(deadline.cutOffNote(FALLBACK.timedOut, "gemini-4-hydrogen"), "", "Nano's whole answer gets no note");
assert.match(deadline.cutOffNote(FALLBACK.stalled, "gemini-4-hydrogen"), /gemini-4-hydrogen stopped sending text for 30 seconds, so this answer is cut off/);
const cloudFirst = { mode: "PREFER_IN_CLOUD", reason: routing.REASONS.none };
assert.equal(routing.reasonAfterAnswer(cloudFirst, false, false, FALLBACK.stalled), routing.REASONS.cloudStalled);
assert.equal(routing.reasonAfterAnswer(cloudFirst, true, false, FALLBACK.timedOut), routing.REASONS.cloudTimedOut);
assert.equal(routing.reasonAfterAnswer(cloudFirst, true, false, FALLBACK.failed), routing.REASONS.cloudFailed);
assert.equal(routing.reasonAfterAnswer(cloudFirst, false, false, FALLBACK.none), routing.REASONS.none);
// Only a Nano retry means Nano wrote the answer; a cut-off answer is still the cloud's.
assert.equal(routing.nanoAnsweredInstead(FALLBACK.timedOut), true);
assert.equal(routing.nanoAnsweredInstead(FALLBACK.failed), true);
assert.equal(routing.nanoAnsweredInstead(FALLBACK.stalled), false, "a stalled answer is not labelled on-device");
assert.equal(routing.nanoAnsweredInstead(FALLBACK.none), false);
const chip = routing.describeAnswerSource({ onDevice: false, cloudModelId: "gemini-4-hydrogen", reason: routing.REASONS.cloudStalled });
assert.equal(chip.label, "☁️ Cloud · gemini-4-hydrogen · cut off", "the chip says the cloud answer is incomplete");
assert.equal(chip.kind, "cloud", "and still says the text went to the cloud");

// ===== The SDK's `response` promise never becomes an uncaught AbortError =====
{
  let uncaught = 0;
  const count = () => { uncaught += 1; };
  process.on("unhandledRejection", count);
  const stopper = new AbortController();
  // Like the real SDK: `response` reads a copy of the body and rejects with the abort reason.
  const response = new Promise((_, reject) => stopper.signal.addEventListener("abort", () => reject(stopper.signal.reason)));
  const stream = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => { }) }) };
  const reading = deadline.readAnswer({ stream, response }, stopper.signal, () => { });
  stopper.abort(new DOMException("Generation stopped", "AbortError"));
  await assert.rejects(reading, /Generation stopped/, "the stream still reports the stop");
  await wait(20);
  process.off("unhandledRejection", count);
  assert.equal(uncaught, 0, "the SDK's response promise is handled, so no uncaught AbortError");
}
console.log("Firebase cloud stall checks passed");
