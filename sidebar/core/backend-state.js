// Whether a model is connected and loaded: one explicit state machine.
"use strict";

// ===================== BACKEND STATE =====================
//
//   none ──► ready ──► unloading ──► unloaded
//     ▲        ▲ ▲          │             │
//     │        │ └──────────┘ (a send or  │
//     │        │               a switch)  │
//     │        └──────────────────────────┘ (reload)
//     └──── any state (restart, or every backend failed)
//
// none:      no backend connected (starting up, restarting, or nothing worked).
// ready:     activeBackend can answer now.
// unloading: the idle timer is releasing the model, which can take a network round trip
//            (Ollama). A send, a model switch or a restart in that time wins: the unload
//            then ends without marking anything (see finishModelUnload).
// unloaded:  activeBackend is still chosen, but its model was released from memory (idle
//            timer, or Chrome deleted Nano: ready ──► unloaded directly); ensureModelLoaded()
//            brings it back before a send.
// ready ──► ready is allowed: switching models or reloading a provider connects again.
//
// Which backend is chosen stays in activeBackend ("nano" | "ollama" | provider id | null);
// only the functions below change it, so the two can never disagree.
const BACKEND_TRANSITIONS = {
  none: ["none", "ready"],
  ready: ["ready", "unloading", "unloaded", "none"],
  unloading: ["unloaded", "ready", "none"],
  unloaded: ["ready", "none"],
};

let backendState = "none";

function setBackendState(next) {
  if (!BACKEND_TRANSITIONS[backendState]?.includes(next)) {
    logError(`Backend state cannot go from "${backendState}" to "${next}"`);
    return false;
  }
  backendState = next;
  refreshDebugPanel(); // ui/debug-panel.js shows the state while it is on
  return true;
}

// Called once a backend's init succeeded.
// Both refresh the debug panel again once activeBackend is set: setBackendState ran before it.
function connectBackend(id) {
  if (setBackendState("ready")) activeBackend = id;
  refreshDebugPanel();
}

function disconnectBackend() {
  setBackendState("none");
  activeBackend = null;
  refreshDebugPanel();
}

// Chrome removed Nano: the model is gone at once, with no unload of ours in between.
function markModelUnloaded() {
  return setBackendState("unloaded");
}

// The idle unload has two steps because releasing Ollama's model awaits a request.
function beginModelUnload() {
  return setBackendState("unloading");
}

// Only an unload that is still running may finish: if a send, a switch or a restart moved the
// state on meanwhile, marking the model unloaded now would be wrong for that newer state.
function finishModelUnload() {
  if (backendState !== "unloading") {
    logDebug(`Idle unload ended after the backend moved on to "${backendState}"; left as is.`);
    return false;
  }
  return setBackendState("unloaded");
}

function markModelReloaded() {
  return setBackendState("ready");
}

function isModelUnloaded() {
  return backendState === "unloaded";
}

function isModelUnloading() {
  return backendState === "unloading";
}
