// The cloud answer stream watches its abort signal once, not once per chunk.
// Part of tests/firebase-checks.mjs: runs providers/firebase-cloud-deadline.js in a vm.
import assert from "node:assert/strict";
import vm from "node:vm";
import { read } from "../helpers/sources.mjs";

const deadlineJs = read("providers/firebase-cloud-deadline.js");

// readStream watches the signal once per stream, not once per chunk, and removes that watch at the end.
{
  const sandbox = { window: {}, console, setTimeout, clearTimeout, AbortController, DOMException };
  vm.runInNewContext(read("providers/firebase-routing.js"), sandbox); // the deadline reads FALLBACK from it
  vm.runInNewContext(deadlineJs, sandbox);
  const deadline = sandbox.window.MyLocalAIFirebaseCloudDeadline;
  const watched = new AbortController();
  const { signal } = watched;
  let live = 0;
  let mostAtOnce = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, handler, options) => { if (type === "abort") live += 1; return add(type, handler, options); };
  signal.removeEventListener = (type, handler, options) => { if (type === "abort") live -= 1; return remove(type, handler, options); };
  const manyChunks = { [Symbol.asyncIterator]: async function* () { for (let i = 0; i < 500; i += 1) yield i; } };
  await deadline.readStream(manyChunks, signal, () => { mostAtOnce = Math.max(mostAtOnce, live); });
  assert.equal(mostAtOnce, 1, "one abort watch while the stream is read, however many chunks it has");
  assert.equal(live, 0, "the abort watch is removed when the stream ends");
}
console.log("Firebase cloud stream watch checks passed");
