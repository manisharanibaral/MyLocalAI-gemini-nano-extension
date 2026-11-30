// A stand-in for the bundled Firebase AI Logic SDK (window.MyLocalAIFirebase), so the real
// providers/firebase-backend.js can run in the booted panel. It records every model it builds
// and every request, and answers from "the device" whenever the mode allows it.
export const InferenceMode = {
  PREFER_ON_DEVICE: "prefer_on_device",
  ONLY_ON_DEVICE: "only_on_device",
  PREFER_IN_CLOUD: "prefer_in_cloud",
  ONLY_IN_CLOUD: "only_in_cloud",
};
// The real SDK's values differ from the key names; the backend must compare with the constants.
export const InferenceSource = { ON_DEVICE: "on_device", IN_CLOUD: "in_cloud" };

const plain = (value) => JSON.parse(JSON.stringify(value));

// remoteValues: Remote Config parameters "set in the console", e.g. { cloud_model_fast: "gemini-…" }.
// cloudFails: the cloud call fails (e.g. App Check 403); like the real SDK, "Cloud first" then
// answers on-device without saying why.
// cloudHangs: the cloud model never answers, and the real SDK does NOT fall back for that:
//   "request" — the request never returns (the SDK's own timeout is 3 minutes);
//   "stream"  — the stream starts but no text ever arrives (the SDK has no timeout then);
//   "midway"  — some text arrives, then the stream goes quiet for ever (seen with gemini-4-hydrogen).
// The hung request ends only when the signal it was given aborts, like a real fetch.
// deviceDownloadFails: the on-device model download throws, as when the network drops mid-download.
export function fakeFirebaseSdk({ jsonAnswer = '{"action":"none"}', remoteValues = {}, cloudFails = false, cloudHangs = "", deviceDownloadFails = false } = {}) {
  const calls = { aiOptions: null, apps: 0, models: [], streams: [], json: [], remoteConfigFetches: 0, liveWatchers: 0, liveStops: 0, hungAborts: 0, downloadAttempts: 0 };
  const isCloudMode = (mode) => mode === InferenceMode.PREFER_IN_CLOUD || mode === InferenceMode.ONLY_IN_CLOUD;

  // Settles only when `signal` aborts (counted, so a test sees the hung request was cancelled).
  function hangUntilAborted(signal) {
    return new Promise((_, reject) => signal?.addEventListener("abort", () => {
      calls.hungAborts += 1;
      reject(signal.reason);
    }, { once: true }));
  }
  const liveObservers = new Set();

  function sourceFor(mode) {
    if (mode === InferenceMode.ONLY_IN_CLOUD) return InferenceSource.IN_CLOUD;
    if (mode === InferenceMode.PREFER_IN_CLOUD) return cloudFails ? InferenceSource.ON_DEVICE : InferenceSource.IN_CLOUD;
    return InferenceSource.ON_DEVICE;
  }

  // A publish in the console while the panel is open: the values change, then every live
  // observer hears which keys changed (the real SDK has fetched them but not activated them).
  async function publishRemoteValues(values) {
    Object.assign(remoteValues, values);
    for (const observer of liveObservers) await observer.next({ getUpdatedKeys: () => new Set(Object.keys(values)) });
  }

  const sdk = {
    InferenceMode,
    InferenceSource,
    initializeApp: (config) => { calls.apps += 1; return { config }; },
    initializeAppCheck() { },
    CustomProvider: class { },
    GoogleAIBackend: class { },
    getAI: (app, options = {}) => { calls.aiOptions = { useLimitedUseAppCheckTokens: options.useLimitedUseAppCheckTokens }; return { app }; },
    getRemoteConfig: () => ({ settings: {} }),
    fetchAndActivate: async () => { calls.remoteConfigFetches += 1; return true; },
    activate: async () => true,
    onConfigUpdate(_remoteConfig, observer) {
      calls.liveWatchers += 1;
      liveObservers.add(observer);
      return () => { calls.liveStops += 1; liveObservers.delete(observer); };
    },
    getValue: (_remoteConfig, key) => ({
      asString: () => remoteValues[key] ?? "",
      getSource: () => (key in remoteValues ? "remote" : "static"),
    }),
    getGenerativeModel(_ai, params) {
      calls.models.push(plain(params));
      const source = sourceFor(params.mode);
      return {
        async initializeDeviceModel() {
          calls.downloadAttempts += 1;
          if (deviceDownloadFails) throw new Error("download blocked");
        },
        async generateContentStream(request, options = {}) {
          calls.streams.push({ params: plain(params), request: plain(request) });
          if (cloudHangs === "request" && isCloudMode(params.mode)) await hangUntilAborted(options.signal);
          if (cloudHangs === "stream" && isCloudMode(params.mode)) {
            return { stream: (async function* silent() { await hangUntilAborted(options.signal); })() };
          }
          if (cloudHangs === "midway" && isCloudMode(params.mode)) {
            return { stream: (async function* stalls() {
              yield { text: () => "To install it, ", inferenceSource: source };
              await hangUntilAborted(options.signal);
            })() };
          }
          async function* chunks() {
            yield { text: () => "Hello ", inferenceSource: source };
            // Like the real SDK, only the cloud reports token counts (on the last chunk).
            const usageMetadata = source === InferenceSource.IN_CLOUD ? { promptTokenCount: 120, candidatesTokenCount: 8, totalTokenCount: 128 } : undefined;
            yield { text: () => "there", inferenceSource: source, usageMetadata };
          }
          return { stream: chunks() };
        },
        async generateContent(request, options = {}) {
          calls.json.push({ params: plain(params), request: plain(request) });
          if (cloudHangs && isCloudMode(params.mode)) await hangUntilAborted(options.signal);
          return { response: { text: () => jsonAnswer, inferenceSource: source } };
        },
      };
    },
  };
  return { sdk, calls, publishRemoteValues };
}

// Everything the panel needs to boot as the firebase-hybrid edition with this fake SDK.
// deviceStatus: what LanguageModel.availability() says about on-device Gemini Nano.
// userActivation: the page has a recent user gesture, which Chrome needs to start a download.
export function firebasePanelOptions(sdk, storage = {}, { deviceStatus = "available", userActivation = false } = {}) {
  return {
    storage,
    globals: {
      ...(userActivation ? { navigator: { userAgent: "Chrome/140", language: "en", userActivation: { isActive: true } } } : {}),
      MyLocalAIFirebase: sdk,
      MYLOCALAI_FIREBASE: { config: { apiKey: "test-key", projectId: "test-project", appId: "test-app" }, appCheckDebugToken: "" },
      LanguageModel: { availability: async () => deviceStatus, params: async () => ({ maxTopK: 8, maxTemperature: 2 }) },
      self: {},
    },
    afterScripts: { "config.js": 'window.MYLOCALAI_CONFIG = { edition: "firebase-hybrid", backends: ["firebase"] };' },
  };
}
