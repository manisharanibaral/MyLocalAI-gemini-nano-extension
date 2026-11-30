// Console output for the panel, behind one switch.
"use strict";

// ===================== LOGGING =====================
// Progress lines ("found the API", "model loaded") only print when debug logging is on, so a
// normal user's console stays quiet. Warnings and errors always print: they mean something
// went wrong and are what a bug report needs.
// Turn debug logging on from the panel's DevTools console:
//   localStorage.setItem("debugLogs", "1")   (and "0" or removeItem to turn it off)
const DEBUG_LOG_KEY = "debugLogs";
const LOG_PREFIX = "[MyLocalAI]";

function isDebugLogging() {
  try {
    return localStorage.getItem(DEBUG_LOG_KEY) === "1";
  } catch (err) {
    // Storage blocked: stay quiet rather than spam, but say once why debug output is missing.
    console.warn(LOG_PREFIX, "Could not read the debug-log setting:", err);
    return false;
  }
}

function logDebug(...args) {
  if (isDebugLogging()) console.log(LOG_PREFIX, ...args);
}

function logWarn(...args) {
  console.warn(LOG_PREFIX, ...args);
}

function logError(...args) {
  console.error(LOG_PREFIX, ...args);
}
