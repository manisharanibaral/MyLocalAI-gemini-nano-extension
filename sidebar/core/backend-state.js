// Whether a model is connected and loaded: one explicit state machine.
"use strict";

// ===================== BACKEND STATE =====================
//
//   none ──► ready ◄──► unloaded
//     ▲        │           │
//     └────────┴───────────┘   (restart, or every backend failed)
//
// none:     no backend connected (starting up, restarting, or nothing worked).
// ready:    activeBackend can answer now.
// unloaded: activeBackend is still chosen, but its model was released from memory (idle
//           timer, or Chrome deleted Nano); ensureModelLoaded() brings it back before a send.
// ready ──► ready is allowed: switching models or reloading a provider connects again.
//
// Which backend is chosen stays in activeBackend ("nano" | "ollama" | provider id | null);
// only the functions below change it, so the two can never disagree.
const BACKEND_TRANSITIONS = {
  none: ["none", "ready"],
  ready: ["ready", "unloaded", "none"],
  unloaded: ["ready", "none"],
};

let backendState = "none";

function setBackendState(next) {
  if (!BACKEND_TRANSITIONS[backendState]?.includes(next)) {
    logError(`Backend state cannot go from "${backendState}" to "${next}"`);
    return false;
  }
  backendState = next;
  return true;
}

// Called once a backend's init succeeded.
function connectBackend(id) {
  if (setBackendState("ready")) activeBackend = id;
}

function disconnectBackend() {
  setBackendState("none");
  activeBackend = null;
}

function markModelUnloaded() {
  return setBackendState("unloaded");
}

function markModelReloaded() {
  return setBackendState("ready");
}

function isModelUnloaded() {
  return backendState === "unloaded";
}
