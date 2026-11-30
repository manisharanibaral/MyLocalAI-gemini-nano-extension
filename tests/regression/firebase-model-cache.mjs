// Firebase model reuse: the memory check's JSON calls must not open a new on-device session each time.
// Part of tests/regression-checks.mjs: runs providers/firebase-model-cache.js against a fake SDK.
import assert from "node:assert/strict";
import vm from "node:vm";
import { read } from "../helpers/sources.mjs";

const cacheJs = read("providers/firebase-model-cache.js");
const backendJs = read("providers/firebase-backend.js");

// The model is built in the cache module, and the memory tool's JSON calls use their own slot.
assert.ok(cacheJs.includes("sdk.getGenerativeModel("), "firebase-model-cache.js should build the model");
assert.match(backendJs, /cachedModelFor\("json"/, "the memory tool's JSON calls must reuse their own cached model");
assert.equal(/sdk\.getGenerativeModel\(/.test(backendJs), false, "firebase-backend.js must not build models directly");

// A fake SDK that counts how many model objects get built, as a stand-in for on-device sessions.
function loadCache() {
  const sandbox = { window: {} };
  vm.runInNewContext(cacheJs, sandbox);
  const built = [];
  const sdk = {
    getGenerativeModel(_ai, params) {
      const model = { params };
      built.push(model);
      return model;
    },
  };
  return { cache: sandbox.window.MyLocalAIFirebaseModelCache, sdk, built };
}

{
  const { cache, sdk, built } = loadCache();
  const params = { mode: "ONLY_ON_DEVICE", promptOptions: { responseConstraint: { type: "object" } } };
  const first = cache.cachedModelFor("json", sdk, {}, params);
  const second = cache.cachedModelFor("json", sdk, {}, { ...params });
  assert.equal(first, second, "the same JSON params reuse the same model object");
  assert.equal(built.length, 1, "a second memory check builds no new model");
}

{
  const { cache, sdk, built } = loadCache();
  const params = { mode: "ONLY_ON_DEVICE" };
  const chat = cache.cachedModelFor("chat", sdk, {}, params);
  const json = cache.cachedModelFor("json", sdk, {}, params);
  assert.notEqual(chat, json, "chat and JSON calls never share a model (the JSON constraint stays out of chat)");
  assert.equal(built.length, 2);
}

{
  const { cache, sdk, built } = loadCache();
  cache.cachedModelFor("json", sdk, {}, { mode: "ONLY_ON_DEVICE" });
  cache.cachedModelFor("json", sdk, {}, { mode: "PREFER_ON_DEVICE" });
  assert.equal(built.length, 2, "changed params rebuild the model");
}

{
  const { cache, sdk, built } = loadCache();
  const params = { mode: "ONLY_ON_DEVICE" };
  cache.cachedModelFor("json", sdk, {}, params);
  cache.clearCachedModels();
  cache.cachedModelFor("json", sdk, {}, params);
  assert.equal(built.length, 2, "clearing the cache (idle unload, settings applied) rebuilds the model");
}

console.log("Firebase model cache checks passed");
