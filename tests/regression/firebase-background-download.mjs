// Firebase background Gemini Nano download: one explicit state machine (idle ⇄ running), so a
// second message cannot start a second download, and every run ends with a fresh availability check.
// Part of tests/regression-checks.mjs: runs providers/firebase-background-download.js in a vm.
import assert from "node:assert/strict";
import vm from "node:vm";
import { read } from "../helpers/sources.mjs";

const downloadJs = read("providers/firebase-background-download.js");
const backendJs = read("providers/firebase-backend.js");

// The backend uses the state machine, and no longer tracks the download with a status string.
assert.match(backendJs, /MyLocalAIFirebaseBackgroundDownload\.create\(/, "the backend should create the download state machine");
assert.equal(/status = "downloading"/.test(backendJs), false, "the download must not fake a \"downloading\" availability status");
assert.match(read("sidebar.html"), /providers\/firebase-background-download\.js/, "sidebar.html loads the state machine before the backend");

function load() {
  const sandbox = { window: {}, console };
  vm.runInNewContext(downloadJs, sandbox);
  return sandbox.window.MyLocalAIFirebaseBackgroundDownload;
}

// Each run's download waits for the test to resolve it, so overlapping starts can be seen.
function harness({ canStart = () => true, failWith = null } = {}) {
  const log = { downloads: 0, finished: 0, errors: [] };
  const pending = [];
  const machine = load().create({
    canStart,
    download: () => {
      log.downloads += 1;
      return new Promise((resolve, reject) => pending.push(() => (failWith ? reject(failWith) : resolve())));
    },
    onError: (err) => log.errors.push(err.message),
    onFinished: () => { log.finished += 1; },
  });
  return { machine, log, finishNext: () => pending.shift()() };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

{
  // A second message while a download runs does not start another one.
  const { machine, log, finishNext } = harness();
  assert.equal(machine.currentStage(), "idle");
  machine.start({});
  machine.start({});
  assert.equal(machine.currentStage(), "running");
  await flush();
  assert.equal(log.downloads, 1, "only one download runs at a time");
  finishNext();
  await flush();
  assert.equal(machine.currentStage(), "idle", "the run ends back at idle");
  assert.equal(log.finished, 1, "the availability check runs once, after the download");
}

{
  // A failed download is reported, still re-checked, and the next message can start a new one.
  const { machine, log, finishNext } = harness({ failWith: new Error("network dropped") });
  machine.start({});
  await flush();
  finishNext();
  await flush();
  assert.deepEqual(log.errors, ["network dropped"], "the failure is reported");
  assert.equal(log.finished, 1, "the status is re-read even after a failure");
  assert.equal(machine.currentStage(), "idle", "a failure does not leave the download stuck");
  machine.start({});
  await flush();
  assert.equal(log.downloads, 2, "the next message retries the download");
}

{
  // Starts are refused, not queued, when the page has no user gesture (canStart says no).
  const { machine, log } = harness({ canStart: () => false });
  machine.start({});
  assert.equal(log.downloads, 0);
  assert.equal(machine.currentStage(), "idle");
}

{
  // The table allows idle → running and running → idle, and nothing that stays put.
  const { MOVES, STAGE } = load();
  assert.deepEqual([...MOVES.idle], [STAGE.running], "idle may only start a download");
  assert.deepEqual([...MOVES.running], [STAGE.idle], "a running download may only end");
}

console.log("Firebase background download checks passed");
