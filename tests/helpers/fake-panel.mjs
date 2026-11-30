// A just-enough browser for booting the side panel in Node: every element lookup succeeds, and
// only the behaviour the boot and send paths touch is real. It renders nothing.
import vm from "node:vm";
import { read, scriptPaths } from "./sources.mjs";

class FakeElement {
  constructor() {
    this.children = [];
    this.options = [];
    this.listeners = {};
    this.dataset = {};
    this.style = {};
    this.value = "";
    this.textContent = "";
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force = !classes.has(name)) => {
        if (force) classes.add(name);
        else classes.delete(name);
        return force;
      },
    };
  }
  get innerHTML() { return this.textContent; }
  set innerHTML(html) { this.textContent = html; this.children = []; }
  // parentElement is kept because the panel finds an answer's button row through it.
  append(...nodes) { nodes.forEach((node) => this.adopt(node)); this.children.push(...nodes); }
  prepend(...nodes) { nodes.forEach((node) => this.adopt(node)); this.children.unshift(...nodes); }
  appendChild(node) { this.adopt(node); this.children.push(node); return node; }
  adopt(node) { if (node instanceof FakeElement) node.parentElement = this; }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  fire(type, event = {}) { (this.listeners[type] || []).forEach((handler) => handler({ target: this, ...event })); }
  setAttribute() { }
  // Class selectors only: that is how the panel looks inside elements it has just built.
  querySelector(selector) {
    for (const child of this.children) {
      if (`.${child.className}`.split(" ")[0] === selector) return child;
      const found = child.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll() { return []; }
  contains() { return false; }
  focus() { }
  // <dialog>: close() fires "close" like the browser, which is also how Escape reaches the panel.
  showModal() { this.open = true; }
  close() {
    if (!this.open) return;
    this.open = false;
    this.fire("close");
  }
}

function fakeDocument() {
  const bySelector = new Map();
  const responseCounts = ["1", "2", "3", "4", "5"].map((value) => Object.assign(new FakeElement(), { value }));
  return {
    createElement: () => new FakeElement(),
    addEventListener() { },
    querySelector(selector) {
      if (!bySelector.has(selector)) bySelector.set(selector, new FakeElement());
      return bySelector.get(selector);
    },
    querySelectorAll: (selector) => (selector.includes("response-count") ? responseCounts : []),
    // Same elements as querySelector("#id"), so provider files that use getElementById are wired too.
    getElementById(id) { return this.querySelector(`#${id}`); },
  };
}

// quotaChars: like the real ~5 MB localStorage, a write that would take the total (keys + values)
// past this many characters throws QuotaExceededError and changes nothing. Infinity = no limit.
function fakeStorage(initial = {}, quotaChars = Infinity) {
  const items = new Map(Object.entries(initial));
  const sizeWith = (key, value) => {
    let total = key.length + value.length;
    for (const [k, v] of items) if (k !== key) total += k.length + v.length;
    return total;
  };
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem(key, value) {
      const text = String(value);
      if (sizeWith(key, text) > quotaChars) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      items.set(key, text);
    },
    removeItem: (key) => items.delete(key),
    clear: () => items.clear(),
  };
}

// Runs sidebar.html's scripts one by one in a shared global scope, as the browser does.
// Vendor libraries are left out: the panel falls back to plain text without them.
// storage: localStorage items already saved before the panel opens (e.g. settings).
// afterScripts: { path: code } run right after that script, e.g. to switch config.js's edition.
// Every booted panel, so structure-checks.mjs can check all of them for state machine errors.
const bootedPanels = [];

// Console lines the panel wrote, by level. Errors are still printed, as a real console would.
function recordingConsole(logs) {
  const record = (level) => (...args) => logs[level].push(args.map(String).join(" "));
  return {
    log: record("log"), info: record("log"), warn: record("warn"),
    error: (...args) => { record("error")(...args); console.error(...args); },
  };
}

// The illegal moves any booted panel logged (core/panel-state.js, core/backend-state.js).
export function illegalStateChanges() {
  return bootedPanels.flatMap((panel) => panel.logs.error.filter((line) => line.includes("state cannot go")));
}

// storageQuotaChars: makes localStorage fill up (see fakeStorage).
// globals.chrome is merged over the default chrome API, so a test adds only the parts it needs.
export function bootPanel({ globals = {}, storage = {}, afterScripts = {}, storageQuotaChars = Infinity } = {}) {
  const { chrome: extraChrome = {}, ...otherGlobals } = globals;
  const document = fakeDocument();
  const logs = { log: [], warn: [], error: [] };
  const windowListeners = {};
  const context = vm.createContext({
    addEventListener: (type, handler) => (windowListeners[type] ||= []).push(handler),
    console: recordingConsole(logs),
    document,
    localStorage: fakeStorage(storage, storageQuotaChars),
    navigator: { userAgent: "Chrome/140", language: "en" },
    chrome: {
      runtime: { id: "test", sendMessage: (_message, reply) => reply({}), onMessage: { addListener() { } } },
      tts: { getVoices: (reply) => reply([]), stop() { } },
      ...extraChrome,
    },
    DOMParser: class { parseFromString() { return { body: { childNodes: [] }, documentElement: new FakeElement() }; } },
    requestAnimationFrame: (frame) => setImmediate(frame),
    setTimeout, clearTimeout, AbortController, AbortSignal, DOMException, TextDecoder, Blob, URL,
    ...otherGlobals,
  });
  context.window = context;
  for (const path of scriptPaths.filter((p) => !p.startsWith("vendor/"))) {
    vm.runInContext(read(path), context, { filename: path });
    if (afterScripts[path]) vm.runInContext(afterScripts[path], context);
  }
  const panel = {
    logs,
    element: (selector) => document.querySelector(selector),
    // Reads a top-level `let`/`const` of the panel scripts, which are not properties of the context.
    evaluate: (code) => vm.runInContext(code, context),
    // Delivers a window event, e.g. the "storage" event another window's panel causes.
    fireWindowEvent: (type, event) => (windowListeners[type] || []).forEach((handler) => handler(event)),
  };
  bootedPanels.push(panel);
  return panel;
}

export async function until(condition, what) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
