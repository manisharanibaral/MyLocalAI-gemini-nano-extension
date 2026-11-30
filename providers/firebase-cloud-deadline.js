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
 * error. Once text flows, each new piece must follow within `timing.cloudSilenceMs`: a stream that
 * goes quiet half-way (seen with `gemini-4-hydrogen`) is ended and the text so far is kept, with a
 * note that it was cut off. Nano is not asked then, since the user already sees the cloud's answer.
 * Used by providers/firebase-backend.js through window.MyLocalAIFirebaseCloudDeadline.
 */
(() => {
  "use strict";

  // Tests lower this; it is read on every request, never copied.
  // One minute: a cold cloud model can take well over 20 s to start, and a shorter
  // deadline sent good answers to Nano too early.
  // Half a minute of silence between two pieces of text: far longer than a live stream ever
  // pauses, so only a stuck one is cut off.
  const timing = { cloudFirstTextMs: 60000, cloudSilenceMs: 30000 };

  // The deadline's explicit states. NEXT lists the only moves; a state not in NEXT is final.
  //   waiting   → answering          first text arrived: from now on only silence is timed
  //   waiting   → timed-out          no text within cloudFirstTextMs: the attempt is aborted
  //   waiting   → failed             the request failed before any text
  //   answering → stalled            no new text for cloudSilenceMs: aborted, its text kept
  //   answering → failed-mid-answer  the request failed after the user saw some text
  //   waiting | answering → finished the answer ended normally
  //   waiting | answering → stopped  the user pressed Stop
  const DEADLINE = {
    waiting: "waiting", answering: "answering", finished: "finished", timedOut: "timed-out",
    stalled: "stalled", failed: "failed", failedMidAnswer: "failed-mid-answer", stopped: "stopped",
  };
  const NEXT = {
    [DEADLINE.waiting]: [DEADLINE.answering, DEADLINE.timedOut, DEADLINE.failed, DEADLINE.finished, DEADLINE.stopped],
    [DEADLINE.answering]: [DEADLINE.stalled, DEADLINE.failedMidAnswer, DEADLINE.finished, DEADLINE.stopped],
  };

  function canMove(from, to) {
    return (NEXT[from] || []).includes(to);
  }

  // What runWithCloudDeadline did, named in firebase-routing.js (loaded before this file).
  const { FALLBACK } = window.MyLocalAIFirebaseRouting;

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
  // noteText(answerSoFar) is called for every piece of text; a stalled attempt hands that
  // partial answer back through partial(). finish() / fail() record how the attempt ended,
  // and release() clears the timers and the Stop listener (always, in a finally).
  function startFirstTextDeadline(userSignal, ms, silenceMs = timing.cloudSilenceMs) {
    const controller = new AbortController();
    let state = DEADLINE.waiting;
    let partial = null;
    let silenceTimer = null;
    const moveTo = (next) => {
      if (!canMove(state, next)) return false;
      state = next;
      return true;
    };

    const onUserStop = () => { moveTo(DEADLINE.stopped); controller.abort(abortError()); };
    if (userSignal?.aborted) onUserStop();
    userSignal?.addEventListener("abort", onUserStop, { once: true });

    const firstTextTimer = setTimeout(() => {
      if (moveTo(DEADLINE.timedOut)) controller.abort(new DOMException("No cloud answer in time", "TimeoutError"));
    }, ms);

    // Restarted by every piece of text, so it fires only after silenceMs with nothing new.
    const restartSilenceTimer = () => {
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        if (moveTo(DEADLINE.stalled)) controller.abort(new DOMException("The cloud stopped sending text", "TimeoutError"));
      }, silenceMs);
    };

    return {
      signal: controller.signal,
      noteText(answerSoFar) {
        if (moveTo(DEADLINE.answering)) clearTimeout(firstTextTimer);
        if (state !== DEADLINE.answering) return; // late text after the attempt ended changes nothing
        partial = answerSoFar ?? partial;
        restartSilenceTimer();
      },
      finish() { moveTo(DEADLINE.finished); },
      // A timeout, stall or Stop already chose its own state; only an unexplained error moves here.
      fail() { moveTo(state === DEADLINE.answering ? DEADLINE.failedMidAnswer : DEADLINE.failed); },
      state: () => state,
      partial: () => partial,
      release() {
        clearTimeout(firstTextTimer);
        clearTimeout(silenceTimer);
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

  // Reads an SDK streaming result. The SDK also returns `response`: a second promise that reads a
  // copy of the same network body. When we abort (Stop, deadline, stall) it rejects too, and with
  // nobody listening Chrome logged "Uncaught (in promise) AbortError". The same failure already
  // reaches us through `stream`, so this copy only needs to be marked as handled.
  function readAnswer(result, signal, onChunk) {
    Promise.resolve(result.response).catch((err) => console.debug("[MyLocalAI] SDK summary promise ended with the stream:", err?.message));
    return readStream(result.stream, signal, onChunk);
  }

  /**
   * Runs one request with the deadline, and decides what happens when the cloud gives nothing.
   *   attempt(signal, noteText) → the request on the route's own mode
   *   retryOnDevice(signal)     → the same request on Gemini Nano only
   * Returns { result, fallback } with fallback one of FALLBACK (firebase-routing.js);
   * on FALLBACK.stalled, result is the partial answer last passed to noteText.
   */
  async function runWithCloudDeadline({ modeKey, signal, attempt, retryOnDevice, deviceReady, cloudModelName }) {
    if (!watchesCloud(modeKey)) return { result: await attempt(signal, () => { }), fallback: FALLBACK.none };
    const deadline = startFirstTextDeadline(signal, timing.cloudFirstTextMs);
    try {
      const result = await attempt(deadline.signal, deadline.noteText);
      deadline.finish();
      return { result, fallback: FALLBACK.none };
    } catch (err) {
      deadline.fail();
      return await afterFailedAttempt({ deadline, err, modeKey, signal, retryOnDevice, deviceReady, cloudModelName });
    } finally {
      deadline.release();
    }
  }

  // One branch per final state of a failed attempt, so every way an attempt can end is handled on purpose.
  async function afterFailedAttempt({ deadline, err, modeKey, signal, retryOnDevice, deviceReady, cloudModelName }) {
    switch (deadline.state()) {
      case DEADLINE.stopped:
        throw abortError();
      case DEADLINE.stalled:
        return keepStalledAnswer(deadline, cloudModelName);
      case DEADLINE.failedMidAnswer:
        throw err; // the user already sees part of this answer; a different one from Nano would confuse
      case DEADLINE.timedOut:
      case DEADLINE.failed:
        return askNanoInstead({ timedOut: deadline.state() === DEADLINE.timedOut, err, modeKey, signal, retryOnDevice, deviceReady, cloudModelName });
      default:
        throw err;
    }
  }

  // The cloud gave no text at all: "Cloud first" asks Nano once; otherwise the user gets a clear error.
  async function askNanoInstead({ timedOut, err, modeKey, signal, retryOnDevice, deviceReady, cloudModelName }) {
    if (modeKey === "PREFER_IN_CLOUD" && deviceReady()) {
      console.warn(`[MyLocalAI] Cloud first: ${cloudModelName} ${timedOut ? `sent no text within ${seconds()} s` : `failed (${err?.message})`}, so Gemini Nano answers instead.`);
      return { result: await retryOnDevice(signal), fallback: timedOut ? FALLBACK.timedOut : FALLBACK.failed };
    }
    throw timedOut ? new Error(noCloudAnswerMessage(cloudModelName, modeKey)) : err;
  }

  // The cloud went quiet half-way: the user already sees its text, so keep it rather than
  // replace it with a different answer from Nano.
  function keepStalledAnswer(deadline, cloudModelName) {
    console.warn(`[MyLocalAI] ${cloudModelName} stopped sending text for ${silenceSeconds()} s, so the answer was ended where it stopped.`);
    return { result: deadline.partial(), fallback: FALLBACK.stalled };
  }

  // Added to the end of an answer that was cut off, so it never looks complete. "" otherwise.
  function cutOffNote(fallback, cloudModelName) {
    if (fallback !== FALLBACK.stalled) return "";
    return `\n\n_⚠️ ${cloudModelName} stopped sending text for ${silenceSeconds()} seconds, so this answer is cut off. ` +
      "Try again, or pick another cloud model in the model menu._";
  }

  function seconds() {
    return Math.max(1, Math.round(timing.cloudFirstTextMs / 1000));
  }

  function silenceSeconds() {
    return Math.max(1, Math.round(timing.cloudSilenceMs / 1000));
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
    readAnswer,
    raceWithSignal,
    runWithCloudDeadline,
    cutOffNote,
  };
})();
