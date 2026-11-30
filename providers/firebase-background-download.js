/**
 * MyLocalAI — Firebase AI Logic: the background download of Gemini Nano, as an explicit state machine.
 *
 * With cloud allowed, the first message (a user gesture) can start Nano's download in the
 * background; until it finishes, answers come from the cloud. Stages:
 *   idle ──► running ──► idle
 * A download only starts from "idle", so a second message cannot start a second download. Every
 * run ends with onFinished() (a fresh availability check) whether the download worked or not, so
 * a failure shows up as "downloadable" again and a later message can retry it.
 * providers/firebase-backend.js creates one with window.MyLocalAIFirebaseBackgroundDownload.create.
 */
(() => {
  "use strict";

  const STAGE = { idle: "idle", running: "running" };
  // Which stage may move to which. Anything else is refused and logged, never applied.
  const MOVES = { idle: [STAGE.running], running: [STAGE.idle] };

  // canStart(): whether the device model can be downloaded right now (Chrome needs a user gesture).
  // download(settings): starts the download and resolves when it is done.
  // onFinished(): runs after every download, success or failure.
  // onError(err): reports a failed download; the failure is then still followed by onFinished().
  function create({ canStart, download, onFinished, onError }) {
    let stage = STAGE.idle;

    function move(next) {
      if (!MOVES[stage].includes(next)) {
        console.warn(`[MyLocalAI] Background Gemini Nano download cannot go from "${stage}" to "${next}"`);
        return false;
      }
      stage = next;
      return true;
    }

    function start(settings) {
      if (stage !== STAGE.idle || !canStart()) return;
      move(STAGE.running);
      Promise.resolve()
        .then(() => download(settings))
        .catch((err) => onError(err))
        .then(() => onFinished())
        .finally(() => move(STAGE.idle));
    }

    return { start, currentStage: () => stage };
  }

  window.MyLocalAIFirebaseBackgroundDownload = { STAGE, MOVES, create };
})();
