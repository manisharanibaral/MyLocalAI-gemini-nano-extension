// A small box above the prompt bar that shows what the panel is doing right now: which AI
// answers, the state machines (core/panel-state.js, core/backend-state.js, the memory check in
// memory/memory-tool.js) and token use.
// Off by default (Settings → Developer). In a demo it shows an answer moving from on-device to
// the cloud live; while developing it shows a stuck state at a glance.
"use strict";

// ===================== DEBUG PANEL =====================
const DEBUG_PANEL_KEY = "debugPanel";
let debugPanelOn = false;

function setupDebugPanel() {
  debugPanelOn = readDebugPanelSetting();
  debugPanelToggle.checked = debugPanelOn;
  debugPanelToggle.addEventListener("change", () => setDebugPanelOn(debugPanelToggle.checked));
  refreshDebugPanel();
}

function readDebugPanelSetting() {
  try {
    return localStorage.getItem(DEBUG_PANEL_KEY) === "1";
  } catch (err) {
    logWarn("Could not read the debug panel setting; it starts off", err);
    return false;
  }
}

function setDebugPanelOn(on) {
  debugPanelOn = on;
  try {
    localStorage.setItem(DEBUG_PANEL_KEY, on ? "1" : "0");
  } catch (err) {
    logWarn("Could not save the debug panel setting; it applies until the panel closes", err);
  }
  refreshDebugPanel();
}

// Called whenever something it shows changes: setPanelState, setBackendState, updateTokenInfo,
// moveMemoryCheck.
function refreshDebugPanel() {
  debugPanel.classList.toggle("hidden", !debugPanelOn);
  if (!debugPanelOn) return;
  debugPanel.replaceChildren(...debugPanelRows().map(createDebugRow));
}

// [label, value] pairs. A provider (e.g. Firebase hybrid) knows more about its own answers, so
// its rows replace the sidebar's rows of the same name and keep their place.
function debugPanelRows() {
  const rows = new Map([
    ["AI", answeringAiLabel()],
    ["Model", backendState],
    ["Panel", panelState],
    ["Tokens", tokenInfo.textContent || "—"],
    ["Memory", describeMemoryCheck()],
  ]);
  const providerRows = isProviderActive() && externalProvider.debugRows ? externalProvider.debugRows() : [];
  for (const [label, value] of providerRows) rows.set(label, value);
  return [...rows];
}

function answeringAiLabel() {
  if (activeBackend === "nano") return "Gemini Nano · on-device";
  if (activeBackend === "ollama") return `Ollama · ${getOllamaModel()}`;
  if (isProviderActive()) return externalProvider.id;
  return "none";
}

function createDebugRow([label, value]) {
  const row = document.createElement("div");
  row.className = "debug-row";
  const name = document.createElement("span");
  name.className = "debug-label";
  name.textContent = label;
  const text = document.createElement("span");
  text.className = "debug-value";
  text.textContent = String(value);
  row.append(name, text);
  return row;
}
