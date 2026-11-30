/**
 * MyLocalAI — Firebase AI Logic hybrid backend.
 *
 * Registers the "firebase" provider in window.MYLOCALAI_PROVIDERS. The sidebar only talks to it
 * through that interface (init / stream / describe…), so the Nano and Ollama code is untouched.
 *
 * Hybrid inference (Firebase AI Logic Web SDK, bundled in vendor/firebase-ai.js):
 *   - On-device: Gemini Nano through Chrome's Prompt API, driven by the Firebase SDK.
 *   - Cloud: Gemini Developer API through the Firebase AI Logic proxy
 *     (firebasevertexai.googleapis.com), protected by App Check.
 * Cloud is OPT-IN: the default route is on-device only, which never sends chat text anywhere.
 *
 * Nothing here runs unless the edition's config.js lists "firebase" in `backends`; the SDK and
 * the git-ignored firebase-settings.local.js are loaded lazily by init().
 */
(() => {
  "use strict";

  // ===================== CONSTANTS =====================
  const SDK_PATH = "vendor/firebase-ai.js";
  const SETTINGS_PATH = "firebase-settings.local.js";

  // ===================== STATE =====================
  let firebaseServices = null;      // { sdk, app, ai } — created once per page (App Check can't be re-initialized)
  let deviceModel = { status: "unknown", vision: false, limits: null };
  let answerQueue = Promise.resolve();
  let lastInferenceSource = "";     // an sdk.InferenceSource value, for the footer label
  let lastAnswerReason = "";        // a REASONS value, e.g. "cloud-failed", for the footer label
  let lastSetupError = "";
  let lastTokenUse = "";            // describeTokenUse() of the last answer, for the debug panel
  let lastTokenSummary = null;      // tokenUseSummary() of the last answer, for the footer

  // ===================== SETTINGS =====================
  // In providers/firebase-settings.js, which sidebar.html loads first.
  const {
    ROUTES, CLOUD_MODELS, isCloudAllowed, currentRoute, currentCloudModel, applyCloudModelNames,
    bindSettingsUI, setCloudOptInVisible, needsLaunchChoice, askLaunchChoice, listModels, selectModel,
    cloudGenerationConfig,
  } = window.MyLocalAIFirebaseSettings;

  // In providers/firebase-routing.js (per-request routing, answer labels, structured output).
  const {
    REASONS, cloudStatusNote, fitsOnDevice, chooseRequestMode, reasonAfterAnswer, tooLongForDeviceMessage, describeAnswerSource, describeTokenUse, structuredOutputParams,
    tokenUseSummary, formatTokenUse, TOKEN_USE, FALLBACK, nanoAnsweredInstead,
  } = window.MyLocalAIFirebaseRouting;
  // In providers/firebase-shrink.js: Chrome's on-device Summarizer, tried before a long page leaves the device.
  const { shrinkLastPage } = window.MyLocalAIFirebaseShrink;
  const { setupErrorTitle, setupHelpLines } = window.MyLocalAIFirebaseHelp;
  // In providers/firebase-cloud-deadline.js: a slow or silent cloud model can't hang the panel.
  const { runWithCloudDeadline, readStream, raceWithSignal, cutOffNote } = window.MyLocalAIFirebaseCloudDeadline;
  const { TEXT_IO, VISION_IO, checkDeviceModel } = window.MyLocalAIFirebaseDevice;
  // In providers/firebase-model-cache.js: one reused model for chat answers, another for JSON calls.
  const { cachedModelFor, clearCachedModels } = window.MyLocalAIFirebaseModelCache;

  // ===================== LOADING =====================
  // Extension pages may only run scripts shipped with the extension; these are local files.
  function loadScript(path) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = path;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`Could not load ${path}`));
      document.head.appendChild(script);
    });
  }

  async function loadFirebaseSettings() {
    if (!window.MYLOCALAI_FIREBASE) {
      try {
        await loadScript(SETTINGS_PATH);
      } catch (_) {
        throw setupError("FIREBASE_NOT_CONFIGURED");
      }
    }
    const settings = window.MYLOCALAI_FIREBASE || {};
    if (!isRealFirebaseConfig(settings.config)) throw setupError("FIREBASE_NOT_CONFIGURED");
    return settings;
  }

  // The example file ships with "YOUR_…" placeholders; refuse those instead of calling Firebase.
  function isRealFirebaseConfig(config) {
    if (!config) return false;
    return ["apiKey", "projectId", "appId"].every((key) =>
      typeof config[key] === "string" && config[key].trim() && !config[key].startsWith("YOUR_"));
  }

  async function ensureFirebaseServices() {
    if (firebaseServices) return firebaseServices;
    const settings = await loadFirebaseSettings();
    if (!window.MyLocalAIFirebase) await loadScript(SDK_PATH);
    const sdk = window.MyLocalAIFirebase;

    const app = sdk.initializeApp(settings.config);
    initializeAppCheckForExtension(sdk, app, settings.appCheckDebugToken);
    // Limited-use App Check tokens are good for one request only, so a token copied out of this
    // panel cannot be replayed to spend the project's Gemini quota (Firebase SDK v12.14.0+).
    const ai = sdk.getAI(app, { backend: new sdk.GoogleAIBackend(), useLimitedUseAppCheckTokens: true });
    firebaseServices = { sdk, app, ai };
    return firebaseServices;
  }

  // App Check stays ON (Firebase AI Logic enforces it). Chrome extensions have no web attestation
  // provider: reCAPTCHA is a remote script, which MV3 forbids. So this uses App Check's debug
  // token flow: a token registered in the Firebase console (Security → App Check → Manage debug
  // tokens). With no token configured, the SDK generates one and prints it to the console once.
  // The CustomProvider is never asked for a token while a debug token is set.
  function initializeAppCheckForExtension(sdk, app, debugToken) {
    self.FIREBASE_APPCHECK_DEBUG_TOKEN = typeof debugToken === "string" && debugToken.trim() ? debugToken.trim() : true;
    sdk.initializeAppCheck(app, {
      provider: new sdk.CustomProvider({
        getToken: () => Promise.reject(new Error("No App Check attestation provider for Chrome extensions; register a debug token.")),
      }),
      // Fetch a token only when a cloud request needs one, so on-device-only use makes no network calls.
      isTokenAutoRefreshEnabled: false,
    });
  }

  // Remote Config can rename the cloud models (firebase-remote-config.js). Fetched once per panel
  // and then watched live, only on a route that can reach the cloud, so "On-device only" makes
  // no request and closes the live stream.
  let remoteModelNamesLoaded = false;
  let stopWatchingModelNames = null;
  let refreshSidebar = null; // the sidebar's onSettingsChanged, from bindSettingsUI

  async function loadRemoteModelNames() {
    if (remoteModelNamesLoaded) return;
    remoteModelNamesLoaded = true;
    const { sdk, app } = firebaseServices;
    const remoteConfig = window.MyLocalAIFirebaseRemoteConfig;
    applyCloudModelNames(await remoteConfig.fetchCloudModelNames(sdk, app));
    stopWatchingModelNames = remoteConfig.watchCloudModelNames(sdk, app, applyLiveModelNames);
  }

  function stopRemoteModelNames() {
    stopWatchingModelNames?.();
    stopWatchingModelNames = null;
    remoteModelNamesLoaded = false; // a later cloud route fetches and watches again
  }

  // A console publish while the panel is open. The next answer already uses the new name (the
  // model is rebuilt when its params change); the header and model menu are redrawn once the
  // current answer finishes, because the sidebar's restart would stop it.
  function applyLiveModelNames(names) {
    if (Object.keys(applyCloudModelNames(names)).length === 0) return;
    answerQueue.then(() => refreshSidebar?.());
  }

  function bindSettingsUIAndRefresh(options = {}) {
    refreshSidebar = options.onSettingsChanged || null;
    bindSettingsUI(options);
  }

  // ===================== ON-DEVICE MODEL =====================
  // checkDeviceModel() is in providers/firebase-device.js.

  // Downloading needs a user gesture (Chrome rule, repeated in the Firebase docs). Retry is one.
  async function downloadDeviceModel(settings, showProgress) {
    const model = await getModel(settings);
    showProgress("Downloading Gemini Nano…", "Firebase AI Logic is preparing the on-device model. This can take a while.");
    await model.initializeDeviceModel((loaded) => {
      const pct = Math.round((loaded || 0) * 100);
      showProgress(pct >= 100 ? "Preparing Gemini Nano…" : `Downloading Gemini Nano… ${pct}%`, "Keep this panel open.");
    });
    deviceModel = await checkDeviceModel();
  }

  // Stages live in providers/firebase-background-download.js; every run ends with a fresh check.
  const backgroundDownload = window.MyLocalAIFirebaseBackgroundDownload.create({
    canStart: () => deviceModel.status === "downloadable" && Boolean(navigator.userActivation?.isActive),
    download: (settings) => getModel(settings).then((model) => model.initializeDeviceModel()),
    onError: (e) => console.warn("[MyLocalAI] Background Gemini Nano download failed:", e.message),
    onFinished: async () => { deviceModel = await checkDeviceModel(); },
  });

  // ===================== MODEL =====================
  // Both sides get the same system prompt and sampling settings, in each side's own format.
  // modeKey is an sdk.InferenceMode key: the route's own, or one chosen for a single request.
  // Each side's prompt also names that side's model (withCloudIdentity / withDeviceIdentity).
  function buildModelParams(settings, modeKey, cloudModelId) {
    const { sdk } = firebaseServices;
    const cloudModelName = CLOUD_MODELS[cloudModelId].id;
    return {
      mode: sdk.InferenceMode[modeKey],
      inCloudParams: {
        model: cloudModelName,
        systemInstruction: withCloudIdentity(settings.systemPrompt, cloudModelName),
        generationConfig: cloudGenerationConfig(settings, cloudModelName),
      },
      onDeviceParams: {
        createOptions: {
          ...(deviceModel.vision ? VISION_IO : TEXT_IO),
          initialPrompts: [{ role: "system", content: withDeviceIdentity(settings.systemPrompt) }],
          ...deviceSamplingOptions(settings),
        },
      },
    };
  }

  // Chrome accepts temperature/topK only together and only within its params() limits;
  // without known limits, leave Chrome's defaults rather than risk a failing create().
  function deviceSamplingOptions(settings) {
    const limits = deviceModel.limits;
    if (!limits?.maxTopK || !limits?.maxTemperature) return {};
    return {
      temperature: Math.min(settings.temperature, limits.maxTemperature),
      topK: Math.max(1, Math.min(settings.topK, limits.maxTopK)),
    };
  }

  async function getModel(settings, modeKey = ROUTES[currentRoute()].mode) {
    const { sdk, ai } = await ensureFirebaseServices();
    const params = buildModelParams(settings, modeKey, currentCloudModel());
    return cachedModelFor("chat", sdk, ai, params);
  }

  // ===================== MULTI-TURN → SINGLE PROMPT =====================
  // In providers/firebase-prompt.js, which sidebar.html loads first.
  const { buildConversationPrompt, withCloudIdentity, withDeviceIdentity } = window.MyLocalAIFirebasePrompt;

  function buildRequest(prompt, images = []) {
    if (images.length === 0) return prompt;
    // Images are re-encoded as JPEG by the sidebar, one of the two types on-device accepts.
    return [prompt, ...images.map((data) => ({ inlineData: { data, mimeType: "image/jpeg" } }))];
  }

  // ===================== STREAMING =====================
  // The SDK replaces (and destroys) its on-device session on every call, so parallel answers
  // ("Responses at once") would cancel each other. Answers therefore run one after another.
  function stream(args) {
    const run = answerQueue.then(() => streamOnce(args));
    answerQueue = run.catch(() => { });
    return run;
  }

  // So a request that fails cannot show the previous answer's source or token counts.
  function resetAnswerInfo() {
    lastInferenceSource = ""; lastAnswerReason = "";
    lastTokenUse = ""; lastTokenSummary = null;
  }

  async function streamOnce({ history, images, signal, onText, settings }) {
    resetAnswerInfo();
    throwIfAborted(signal);
    backgroundDownload.start(settings);
    const { prompt, shrunk } = await promptForRequest({ history, settings, signal, onText });
    const routing = routeRequest(settings, prompt);
    const request = buildRequest(prompt, images);
    // A cloud answer gets a deadline for its first text; "Cloud first" then asks Nano (firebase-cloud-deadline.js).
    const { result: answer, fallback } = await runWithCloudDeadline({
      modeKey: routing.mode,
      signal,
      attempt: (attemptSignal, noteText) => streamAttempt({ request, modeKey: routing.mode, settings, signal: attemptSignal, onText, noteText }),
      retryOnDevice: (userSignal) => streamAttempt({ request, modeKey: "ONLY_ON_DEVICE", settings, signal: userSignal, onText }),
      deviceReady: () => deviceModel.status === "available",
      cloudModelName: CLOUD_MODELS[currentCloudModel()].id,
    });
    lastInferenceSource = answer.source || sourceImpliedByMode(nanoAnsweredInstead(fallback) ? "ONLY_ON_DEVICE" : routing.mode);
    const tokenOptions = { systemPrompt: settings.systemPrompt, inCloud: !answeredOnDevice() };
    lastTokenUse = describeTokenUse(prompt, answer.usage, tokenOptions);
    lastTokenSummary = tokenUseSummary(prompt, answer.usage, tokenOptions);
    lastAnswerReason = reasonAfterAnswer(routing, answeredOnDevice(), shrunk, fallback);
    if (lastAnswerReason === REASONS.cloudFailed && fallback === FALLBACK.none) {
      console.warn("[MyLocalAI] Cloud first: the cloud request failed, so Gemini Nano answered. See the @firebase errors above (App Check 403 = debug token not registered).");
    }
    return { content: answer.text + cutOffNote(fallback, CLOUD_MODELS[currentCloudModel()].id), reasoning: "", source: answerSource(lastAnswerReason) };
  }

  // One request on one inference mode. `signal` aborts it on Stop or a cloud deadline; noteText gets the answer so far.
  async function streamAttempt({ request, modeKey, settings, signal, onText, noteText = () => { } }) {
    const model = await getModel(settings, modeKey);
    const result = await raceWithSignal(model.generateContentStream(request, { signal }), signal);
    const answer = { text: "", source: "", usage: null };
    await readStream(result.stream, signal, (chunk) => {
      const text = chunk.text();
      answer.text += text;
      if (text) noteText(answer);
      if (chunk.inferenceSource) answer.source = chunk.inferenceSource;
      if (chunk.usageMetadata) answer.usage = chunk.usageMetadata;
      onText(answer.text);
    });
    return answer;
  }

  function answeredOnDevice() {
    return lastInferenceSource === firebaseServices.sdk.InferenceSource.ON_DEVICE;
  }

  // On a route that prefers the device, a page too long for Nano is first summarised on this
  // device (firebase-shrink.js), so it can stay here instead of going to the cloud.
  async function promptForRequest({ history, settings, signal, onText }) {
    const prompt = buildConversationPrompt(history);
    const fits = (h) => fitsOnDevice({ promptText: buildConversationPrompt(h), systemPrompt: settings.systemPrompt });
    const prefersDevice = ROUTES[currentRoute()].mode !== "PREFER_IN_CLOUD";
    if (!prefersDevice || deviceModel.status !== "available" || fits(history)) return { prompt, shrunk: false };
    const onProgress = () => onText("_Shortening the long text on this device, so it can stay private…_");
    const shorter = await shrinkLastPage({ history, fits, signal, onProgress });
    return shorter ? { prompt: buildConversationPrompt(shorter), shrunk: true } : { prompt, shrunk: false };
  }

  // The user's route, adjusted for this one request (firebase-routing.js decides).
  function routeRequest(settings, promptText) {
    const request = { promptText, systemPrompt: settings.systemPrompt };
    const routing = chooseRequestMode(ROUTES[currentRoute()], request);
    if (routing.reason === REASONS.tooLongAndCloudOff) throw new Error(tooLongForDeviceMessage(request));
    return routing;
  }

  // ONLY_* modes leave no choice, so they say where the answer ran even if a chunk does not.
  function sourceImpliedByMode(modeKey) {
    const { InferenceSource } = firebaseServices.sdk;
    if (modeKey === "ONLY_ON_DEVICE") return InferenceSource.ON_DEVICE;
    if (modeKey === "ONLY_IN_CLOUD") return InferenceSource.IN_CLOUD;
    return "";
  }

  function answerSource(reason) {
    if (!lastInferenceSource) return null;
    return describeAnswerSource({
      onDevice: answeredOnDevice(),
      cloudModelId: CLOUD_MODELS[currentCloudModel()].id,
      reason,
    });
  }

  // ===================== STRUCTURED OUTPUT (memory tool, chat compaction) =====================
  // Firebase hybrid structured output: the schema constrains Nano (responseConstraint) and the
  // cloud model (responseSchema) alike, on the same route as the chat. Queued with the answers
  // for the same reason they are.
  function generateJson(args) {
    const run = answerQueue.then(() => generateJsonOnce(args));
    answerQueue = run.catch(() => { });
    return run;
  }

  async function generateJsonOnce({ prompt, schema, signal, settings }) {
    throwIfAborted(signal);
    await ensureFirebaseServices();
    const routing = routeRequest(settings, prompt);
    // Same deadline as chat answers: a silent cloud must not hold the answer queue (the memory
    // tool runs after every reply, so the next message would wait behind it).
    const { result } = await runWithCloudDeadline({
      modeKey: routing.mode,
      signal,
      attempt: (attemptSignal) => jsonAttempt({ prompt, schema, settings, modeKey: routing.mode, signal: attemptSignal }),
      retryOnDevice: (userSignal) => jsonAttempt({ prompt, schema, settings, modeKey: "ONLY_ON_DEVICE", signal: userSignal }),
      deviceReady: () => deviceModel.status === "available",
      cloudModelName: CLOUD_MODELS[currentCloudModel()].id,
    });
    return result;
  }

  async function jsonAttempt({ prompt, schema, settings, modeKey, signal }) {
    const { sdk, ai } = firebaseServices;
    const params = buildModelParams(settings, modeKey, currentCloudModel());
    const output = structuredOutputParams(schema);
    params.inCloudParams.generationConfig = { ...params.inCloudParams.generationConfig, ...output.cloudGenerationConfig };
    // The memory tool and chat compaction run after replies, so the "Thinking" setting (meant for
    // answers) is left out here: a slow thinking pass would hold up every next message.
    delete params.inCloudParams.generationConfig.thinkingConfig;
    params.onDeviceParams.promptOptions = output.devicePromptOptions;
    // A separate model from the chat's, reused between memory checks (see firebase-model-cache.js).
    const model = cachedModelFor("json", sdk, ai, params);
    const result = await raceWithSignal(model.generateContent(prompt, { signal }), signal);
    return result.response.text();
  }

  // "Free memory when idle": drop the model so its on-device session can be released.
  // The SDK has no public destroy(); the next answer rebuilds the model (and session) lazily.
  function unload() {
    clearCachedModels();
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
  }

  // ===================== INIT =====================
  async function init({ showProgress, settings }) {
    lastSetupError = "";
    setCloudOptInVisible(false);
    try {
      // Before Firebase loads: the route decides whether anything may reach the network.
      if (needsLaunchChoice()) {
        showProgress("How should MyLocalAI run?", "Pick one. You can change it any time in Settings → Cloud & internet.");
        await askLaunchChoice();
      }
      await ensureFirebaseServices();
      deviceModel = await checkDeviceModel();
      const route = ROUTES[currentRoute()];
      if (route.usesCloud) await loadRemoteModelNames();
      if (!route.usesCloud) stopRemoteModelNames();
      if (!route.usesCloud) await requireDeviceModel(settings, showProgress);
      clearCachedModels(); // settings may have changed (Apply & Restart)
      await getModel(settings);
    } catch (err) {
      lastSetupError = err.code || err.message;
      // Offer the cloud opt-in only when on-device is the problem and the config is fine.
      // It stays offered with "Cloud & internet" off: the overlay covers Settings, and the
      // button is an explicit click that turns the switch back on.
      setCloudOptInVisible(err.code === "DEVICE_UNAVAILABLE" || err.code === "DEVICE_NEEDS_GESTURE");
      throw err;
    }
  }

  async function requireDeviceModel(settings, showProgress) {
    if (deviceModel.status === "available") return;
    if (deviceModel.status === "unavailable") throw setupError("DEVICE_UNAVAILABLE");
    if (!navigator.userActivation?.isActive) throw setupError("DEVICE_NEEDS_GESTURE");
    await downloadDeviceModel(settings, showProgress);
    if (deviceModel.status !== "available") throw setupError("DEVICE_UNAVAILABLE");
  }

  function setupError(code) {
    const err = new Error(code);
    err.code = code;
    return err;
  }

  // ===================== UI TEXT =====================
  function describe() {
    const routeId = currentRoute();
    const route = ROUTES[routeId];
    const cloud = CLOUD_MODELS[currentCloudModel()].id;
    const onDevice = deviceModel.status === "available";
    return {
      badge: "Firebase Hybrid",
      hint: route.usesCloud
        ? `Nano${onDevice ? "" : " (not ready)"} + ${cloud}`
        : "Gemini Nano · on-device",
      welcome: route.usesCloud
        ? `Powered by Firebase AI Logic. your messages go to Google's ${cloud}.`
        : "Gemini Nano, on your device. Cloud currently fallback is off.",
      title: "MyLocalAI — Firebase Hybrid",
      // Lets the sidebar say "stays on your device" only when that is true.
      usesCloud: route.usesCloud,
    };
  }

  // Images work wherever the request can actually be served: on-device vision, or the cloud
  // when it will be used for this request (device not ready, or cloud preferred).
  function supportsImages() {
    const route = ROUTES[currentRoute()];
    if (deviceModel.vision) return true;
    return route.usesCloud && (currentRoute() === "prefer-cloud" || deviceModel.status !== "available");
  }

  function statusLine(messageCount) {
    const count = `${messageCount} msgs`;
    if (!lastInferenceSource) return count;
    // Compare with the SDK's constant: its values ("on_device") differ from the key names.
    const where = lastInferenceSource === firebaseServices?.sdk.InferenceSource.ON_DEVICE
      ? `Nano${cloudStatusNote(lastAnswerReason)}`
      : "cloud";
    const tokens = formatTokenUse(lastTokenSummary || { kind: TOKEN_USE.none });
    return [tokens, count, where].filter(Boolean).join(" · ");
  }

  // Rows for the sidebar's debug panel (sidebar/ui/debug-panel.js); they replace its rows of the same name.
  function debugRows() {
    const source = answerSource(lastAnswerReason);
    return [
      ["AI", source ? source.label : `no answer yet · Gemini Nano ${deviceModel.status}`],
      ["Route", ROUTES[currentRoute()].badge],
      ["Tokens", lastTokenUse || "—"],
    ];
  }

  // The setup-failure text lives in providers/firebase-help.js.
  function errorTitle() {
    return setupErrorTitle(lastSetupError);
  }

  function helpLines() {
    return setupHelpLines(lastSetupError);
  }

  // ===================== REGISTRATION =====================
  window.MYLOCALAI_PROVIDERS = window.MYLOCALAI_PROVIDERS || {};
  window.MYLOCALAI_PROVIDERS.firebase = {
    id: "firebase",
    statusMessage: "Starting Firebase AI Logic (hybrid)",
    init,
    stream,
    generateJson,
    unload,
    describe,
    supportsImages,
    statusLine,
    debugRows,
    errorTitle,
    helpLines,
    bindSettingsUI: bindSettingsUIAndRefresh,
    listModels,
    selectModel,
    isCloudAllowed,          // exposed for tests/firebase-checks.mjs
    buildConversationPrompt, // exposed for tests/firebase-checks.mjs
    buildRequest,            // exposed for tests/full-page-checks.mjs
    cloudGenerationConfig,   // exposed for tests/firebase-checks.mjs
  };
})();
