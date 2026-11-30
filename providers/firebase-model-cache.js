/**
 * MyLocalAI — Firebase AI Logic: reuse one model per kind of call.
 *
 * Chat answers and JSON calls (the memory tool, chat compaction) each keep their own model,
 * used through window.MyLocalAIFirebaseModelCache by providers/firebase-backend.js.
 *
 * Why two slots: the chat's on-device session must never get the JSON constraint.
 * Why reuse: the memory check runs after every reply. Building a new model each time opened
 * a new on-device session each time, and the SDK only closes the previous session of the same
 * model object, so the extra sessions were left open until the browser cleaned them up.
 */
(() => {
  "use strict";

  // Each slot holds { key, model }; key is the JSON of the params the model was built from.
  const cache = { chat: null, json: null };

  // Returns the model for `kind` ("chat" | "json"), rebuilt only when its params change.
  function cachedModelFor(kind, sdk, ai, params) {
    const key = JSON.stringify(params);
    if (cache[kind]?.key !== key) cache[kind] = { key, model: sdk.getGenerativeModel(ai, params) };
    return cache[kind].model;
  }

  // Drops every cached model, so the next call builds it again (idle unload, settings applied).
  function clearCachedModels() {
    cache.chat = null;
    cache.json = null;
  }

  window.MyLocalAIFirebaseModelCache = { cachedModelFor, clearCachedModels };
})();
