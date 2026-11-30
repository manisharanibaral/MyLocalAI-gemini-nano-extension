/**
 * MyLocalAI — Firebase AI Logic: a deadline for cloud answers.
 *
 * Why this exists: the Firebase SDK's own timeout is 180 s and only covers the wait for the
 * response headers; once the stream has started it never times out. Its "Cloud first" fallback
 * to Gemini Nano also runs only when the request *fails* (FETCH_ERROR, ERROR, API_NOT_ENABLED),
 * never when the cloud is just silent, and a timeout (an AbortError) is excluded too. So a slow
 * or stuck cloud model left the panel on "…" for minutes, with every later answer queued behind it.
 *
 * Here, a cloud answer must show its first text within `timing.cloudFirstTextMs`. If it does not
 * (or fails before any text), "Cloud first" asks Gemini Nano once instead; "Cloud only" shows an
 * error. Used by providers/firebase-backend.js through window.MyLocalAIFirebaseCloudDeadline.
 */
(() => {
  "use strict";

  // Tests lower this; it is read on every request, never copied.
  // One minute: a cold cloud model can take well over 20 s to start, and a shorter
  // deadline sent good answers to Nano too early.
  const timing = { cloudFirstTextMs: 60000 };

  // The deadline's explicit states. Only "waiting" can move, and only once:
  //   waiting → answering   (first text arrived: the cloud is alive, no more deadline)
  //   waiting → timed-out   (no text in time: the attempt is aborted)
  //   waiting → stopped     (the attempt ended, or the user pressed Stop)
  const DEADLINE = { waiting: "waiting", answering: "answering", timedOut: "timed-out", stopped: "stopped" };

  // Which inference modes send the request to the cloud first, so need the deadline.
  // "On-device first" is left alone: Nano can take a while to load its first session.
  const CLOUD_FIRST_MODES = ["PREFER_IN_CLOUD", "ONLY_IN_CLOUD"];

  function watchesCloud(modeKey) {
    return CLOUD_FIRST_MODES.includes(modeKey);
  }

  function abortError() {
    return new DOMException("Generation stopped", "AbortError");
  }

  // One deadline per attempt. Its signal aborts on the user's Stop or when time runs out,
  // and is what the attempt hands to the SDK and to readStream().
  function startFirstTextDeadline(userSignal, ms) {
    const controller = new AbortController();
    let state = DEADLINE.waiting;
    const moveTo = (next) => { if (state === DEADLINE.waiting) state = next; };

    const onUserStop = () => { moveTo(DEADLINE.stopped); controller.abort(abortError()); };
    if (userSignal?.aborted) onUserStop();
    userSignal?.addEventListener("abort", onUserStop, { once: true });

    const timer = setTimeout(() => {
      moveTo(DEADLINE.timedOut);
      if (state === DEADLINE.timedOut) controller.abort(new DOMException("No cloud answer in time", "TimeoutError"));
    }, ms);

    return {
      signal: controller.signal,
      noteText() { moveTo(DEADLINE.answering); clearTimeout(timer); },
      state: () => state,
      stop() {
        moveTo(DEADLINE.stopped);
        clearTimeout(timer);
        userSignal?.removeEventListener("abort", onUserStop);
      },
    };
  }

  // Watches `signal` for one race: `promise` rejects as soon as the signal aborts. The SDK's
  // on-device stream ignores the signal, and a silent cloud stream would otherwise keep
  // `for await` waiting for ever. The listener is removed by dispose() when the race ends, so a
  // long answer does not leave one listener per chunk on the signal.
  function abortWatch(signal) {
    let onAbort = () => { };
    const promise = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason ?? abortError());
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
  }

  function raceWithSignal(promise, signal) {
    if (!signal) return promise;
    const watch = abortWatch(signal);
    return Promise.race([promise, watch.promise]).finally(watch.dispose);
  }

  // One abort watch for the whole stream, not one per chunk.
  async function readStream(stream, signal, onChunk) {
    const iterator = stream[Symbol.asyncIterator]();
    const watch = signal ? abortWatch(signal) : null;
    try {
      for (;;) {
        const next = iterator.next();
        const step = watch ? await Promise.race([next, watch.promise]) : await next;
        if (step.done) return;
        onChunk(step.value);
      }
    } finally {
      watch?.dispose();
      // Ask the stream to close; not awaited, since a stuck stream may never settle.
      Promise.resolve(iterator.return?.()).catch((e) => console.warn("[MyLocalAI] Closing the answer stream failed:", e?.message));
    }
  }

  /**
   * Runs one request with the deadline, and decides what happens when the cloud gives nothing.
   *   attempt(signal, noteText) → the request on the route's own mode
   *   retryOnDevice(signal)     → the same request on Gemini Nano only
   * Returns { result, fallback } where fallback is "" | "timed-out" | "failed".
   */
  async function runWithCloudDeadline({ modeKey, signal, attempt, retryOnDevice, deviceReady, cloudModelName }) {
    if (!watchesCloud(modeKey)) return { result: await attempt(signal, () => { }), fallback: "" };
    const deadline = startFirstTextDeadline(signal, timing.cloudFirstTextMs);
    try {
      return { result: await attempt(deadline.signal, deadline.noteText), fallback: "" };
    } catch (err) {
      // Stop pressed, or the cloud failed half-way through an answer the user already sees.
      if (signal?.aborted) throw abortError();
      if (deadline.state() === DEADLINE.answering) throw err;
      const timedOut = deadline.state() === DEADLINE.timedOut;
      if (modeKey === "PREFER_IN_CLOUD" && deviceReady()) {
        console.warn(`[MyLocalAI] Cloud first: ${cloudModelName} ${timedOut ? `sent no text within ${seconds()} s` : `failed (${err?.message})`}, so Gemini Nano answers instead.`);
        return { result: await retryOnDevice(signal), fallback: timedOut ? "timed-out" : "failed" };
      }
      throw timedOut ? new Error(noCloudAnswerMessage(cloudModelName, modeKey)) : err;
    } finally {
      deadline.stop();
    }
  }

  function seconds() {
    return Math.max(1, Math.round(timing.cloudFirstTextMs / 1000));
  }

  function noCloudAnswerMessage(cloudModelName, modeKey) {
    const nano = modeKey === "PREFER_IN_CLOUD" ? " Gemini Nano is not ready on this device, so it could not answer instead." : "";
    return `${cloudModelName} sent no answer within ${seconds()} seconds, so the request was stopped.${nano} ` +
      "Try again, or pick another cloud model in the model menu.";
  }

  window.MyLocalAIFirebaseCloudDeadline = {
    timing,
    DEADLINE,
    watchesCloud,
    startFirstTextDeadline,
    readStream,
    raceWithSignal,
    runWithCloudDeadline,
  };
})();
