/**
 * MyLocalAI — Firebase AI Logic: per-request routing decisions.
 *
 * The user picks a route (on-device only, on-device first, cloud first). This file decides what
 * one request does within that choice, and how to label where the answer came from. Pure
 * functions with no Firebase calls, so tests run them in a vm; providers/firebase-backend.js
 * uses them through window.MyLocalAIFirebaseRouting.
 */
(() => {
  "use strict";

  // Firebase's hybrid docs: on-device Gemini Nano takes at most 9,216 tokens (text + image).
  const ON_DEVICE_CONTEXT_TOKENS = 9216;
  // Left free for the answer, so a prompt that only just fits still has room to be answered.
  const ON_DEVICE_ANSWER_RESERVE_TOKENS = 1500;
  // English averages ~4 characters per token. Counting 3 errs towards "too long", so a borderline
  // prompt goes to the cloud instead of failing on the device. The hybrid SDK has no countTokens.
  const CHARS_PER_TOKEN = 3;
  // Put in front of any token count that is an estimate, never in front of an exact count.
  const APPROX_SIGN = "≈";

  const REASONS = {
    none: "", tooLongForDevice: "too-long", tooLongAndCloudOff: "too-long-no-cloud", cloudFailed: "cloud-failed",
    shrunkOnDevice: "shrunk-on-device", // the long text was summarised on this device first (firebase-shrink.js)
    cloudTimedOut: "cloud-timed-out",   // the cloud sent no text in time, so Nano answered (firebase-cloud-deadline.js)
    cloudStalled: "cloud-stalled",      // the cloud went quiet half-way, so its answer is cut off (firebase-cloud-deadline.js)
  };

  // How firebase-cloud-deadline.js ended a cloud answer. Named here, next to REASONS, because
  // each one decides the answer's reason (REASON_AFTER_FALLBACK); this file loads first.
  const FALLBACK = {
    none: "none",           // the request's own route answered normally
    timedOut: "timed-out",  // the cloud sent no text in time, so Nano answered
    failed: "failed",       // the cloud failed before any text, so Nano answered
    stalled: "stalled",     // the cloud went quiet half-way; its text so far is the answer
  };
  const REASON_AFTER_FALLBACK = {
    [FALLBACK.timedOut]: REASONS.cloudTimedOut,
    [FALLBACK.failed]: REASONS.cloudFailed,
    [FALLBACK.stalled]: REASONS.cloudStalled,
  };

  // True when Gemini Nano wrote the answer in place of the cloud model.
  function nanoAnsweredInstead(fallback) {
    return fallback === FALLBACK.timedOut || fallback === FALLBACK.failed;
  }

  // Both mean: the user's cloud model did not answer this time.
  function cloudDidNotAnswer(reason) {
    return reason === REASONS.cloudFailed || reason === REASONS.cloudTimedOut;
  }

  // The footer's note after "Nano" when the user's cloud model did not answer.
  function cloudStatusNote(reason) {
    if (!cloudDidNotAnswer(reason)) return "";
    return reason === REASONS.cloudTimedOut ? " (cloud too slow)" : " (cloud failed)";
  }

  function estimateTokens(text) {
    return Math.ceil(String(text ?? "").length / CHARS_PER_TOKEN);
  }

  function fitsOnDevice({ promptText, systemPrompt }) {
    const needed = estimateTokens(promptText) + estimateTokens(systemPrompt);
    return needed <= ON_DEVICE_CONTEXT_TOKENS - ON_DEVICE_ANSWER_RESERVE_TOKENS;
  }

  // Returns { mode, reason }: the InferenceMode key for this request and why it differs from the
  // route's own mode. Only a prompt too long for Nano changes anything:
  //  - "On-device first": it goes straight to the cloud. The SDK only checks that Nano exists,
  //    so it would pick Nano and fail with a context overflow instead of falling back.
  //  - "On-device only": it stays on the device (the user said no cloud); the reason lets the
  //    backend explain the failure instead of showing the Prompt API's error.
  function chooseRequestMode(route, request) {
    if (fitsOnDevice(request)) return { mode: route.mode, reason: REASONS.none };
    if (route.mode === "PREFER_ON_DEVICE") return { mode: "ONLY_IN_CLOUD", reason: REASONS.tooLongForDevice };
    if (route.mode === "ONLY_ON_DEVICE") return { mode: route.mode, reason: REASONS.tooLongAndCloudOff };
    return { mode: route.mode, reason: REASONS.none };
  }

  // After the answer: on "Cloud first" the SDK answers on-device only when the cloud call failed
  // (network, App Check 403, quota…), and it does so silently. Naming that reason keeps the chip
  // honest: the user picked a cloud model and must see that it did not answer.
  // `fallback` (a FALLBACK value) is what firebase-cloud-deadline.js did; it wins when it has a reason.
  function reasonAfterAnswer(routing, answeredOnDevice, shrunk = false, fallback = FALLBACK.none) {
    if (REASON_AFTER_FALLBACK[fallback]) return REASON_AFTER_FALLBACK[fallback];
    if (routing.mode === "PREFER_IN_CLOUD" && answeredOnDevice) return REASONS.cloudFailed;
    if (shrunk && answeredOnDevice) return REASONS.shrunkOnDevice;
    return routing.reason;
  }

  function tooLongForDeviceMessage(request) {
    const tokens = estimateTokens(request.promptText) + estimateTokens(request.systemPrompt);
    return `This message is too long for on-device Gemini Nano (${APPROX_SIGN}${tokens.toLocaleString("en-US")} tokens; ` +
      `about ${(ON_DEVICE_CONTEXT_TOKENS - ON_DEVICE_ANSWER_RESERVE_TOKENS).toLocaleString("en-US")} fit). ` +
      "Shorten it, or choose \"On-device first, cloud Gemini fallback\" in Settings so long documents go to the cloud.";
  }

  // The chip under each answer, so the user always sees whether their text left the device.
  function describeAnswerSource({ onDevice, cloudModelId, reason }) {
    if (onDevice && reason === REASONS.cloudFailed) {
      return {
        kind: "device",
        label: "⚡ On-device · Gemini Nano · cloud failed",
        title: `The cloud request to ${cloudModelId} failed, so Gemini Nano answered on this computer instead. ` +
          "Most often App Check rejected the request: register the panel's App Check debug token in the Firebase console " +
          "(the panel's console shows the exact error).",
      };
    }
    if (onDevice && reason === REASONS.cloudTimedOut) {
      return {
        kind: "device",
        label: "⚡ On-device · Gemini Nano · cloud too slow",
        title: `${cloudModelId} sent no answer in time, so Gemini Nano answered on this computer instead. ` +
          "Try again later, or pick another cloud model in the model menu.",
      };
    }
    if (onDevice && reason === REASONS.shrunkOnDevice) {
      return {
        kind: "device",
        label: "⚡ On-device · Gemini Nano · summarized on device",
        title: "The text was too long for Gemini Nano, so Chrome's on-device Summarizer shortened it first. Nothing left this computer.",
      };
    }
    if (onDevice) {
      return { kind: "device", label: "⚡ On-device · Gemini Nano", title: "Answered by Gemini Nano on this computer; the message did not leave it." };
    }
    if (reason === REASONS.cloudStalled) {
      return {
        kind: "cloud",
        label: `☁️ Cloud · ${cloudModelId} · cut off`,
        title: `${cloudModelId} stopped sending text half-way, so this answer is incomplete. The message was sent to Google.`,
      };
    }
    const why = reason === REASONS.tooLongForDevice ? " · too long for on-device" : "";
    return {
      kind: "cloud",
      label: `☁️ Cloud · ${cloudModelId}${why}`,
      title: "Answered by Google's Gemini API through Firebase AI Logic; the message was sent to Google.",
    };
  }

  // Token counts come in two kinds. The cloud reports its own (usageMetadata): exact. Nano,
  // through the SDK, reports nothing, so its prompt is estimated with the router's rule: approximate,
  // and every place that shows it puts APPROX_SIGN in front.
  // The explicit states a token count can be in. Nothing else is a valid kind.
  const TOKEN_USE = {
    none: "none",         // no answer yet, so nothing to show
    estimate: "estimate", // Nano through the SDK: the input is estimated, the output not counted
    cloud: "cloud",       // the cloud's own usageMetadata: exact
  };

  // Decides the kind from the one answer that just finished. Usage from the cloud wins; otherwise
  // the prompt is estimated, since the SDK does not report Nano's counts. The system prompt
  // (memories, identity line) is counted too, as in tooLongForDeviceMessage. inCloud marks a
  // cloud answer that came without usageMetadata, so the debug panel can say why it is an estimate.
  function tokenUseSummary(promptText, usage, { systemPrompt = "", inCloud = false } = {}) {
    if (usage?.totalTokenCount) {
      return { kind: TOKEN_USE.cloud, inTokens: usage.promptTokenCount ?? null, outTokens: usage.candidatesTokenCount ?? null };
    }
    const inTokens = estimateTokens(promptText) + estimateTokens(systemPrompt);
    return { kind: TOKEN_USE.estimate, inTokens, outTokens: null, cloudSentNoCount: inCloud };
  }

  // Footer text for each kind. Only an estimate gets APPROX_SIGN, so the sign always means "not exact".
  function formatTokenUse(summary) {
    switch (summary.kind) {
      case TOKEN_USE.cloud:
        return `${formatCount(summary.inTokens)} in · ${formatCount(summary.outTokens)} out tokens`;
      case TOKEN_USE.estimate:
        return `${APPROX_SIGN}${formatCount(summary.inTokens)} in tokens`;
      default:
        return "";
    }
  }

  // Debug panel text. The cloud's count is labelled as such; an estimate says so too.
  function describeTokenUse(promptText, usage, options) {
    const summary = tokenUseSummary(promptText, usage, options);
    switch (summary.kind) {
      case TOKEN_USE.cloud:
        return `${formatCount(summary.inTokens)} in · ${formatCount(summary.outTokens)} out (cloud count)`;
      case TOKEN_USE.estimate:
        return `${APPROX_SIGN}${formatCount(summary.inTokens)} in (${summary.cloudSentNoCount ? "estimate, cloud sent no count" : "estimate"})`;
      default:
        return "—";
    }
  }

  // A missing count shows as "?" rather than 0, which would look like a real measurement.
  function formatCount(n) {
    return n === null ? "?" : n.toLocaleString("en-US");
  }

  // Cloud structured output takes an OpenAPI-style schema, which rejects some JSON Schema
  // keywords (additionalProperties, maxLength). On-device responseConstraint takes the full
  // schema, so only the cloud copy is trimmed; the prompt still states the limits.
  const CLOUD_SCHEMA_KEYS = ["type", "properties", "required", "enum", "items", "description", "nullable"];

  function toCloudSchema(schema) {
    if (!schema || typeof schema !== "object") return schema;
    const out = {};
    for (const key of CLOUD_SCHEMA_KEYS) {
      if (!(key in schema)) continue;
      if (key === "properties") {
        out.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [name, toCloudSchema(value)]));
      } else if (key === "items") {
        out.items = toCloudSchema(schema.items);
      } else {
        out[key] = schema[key];
      }
    }
    return out;
  }

  // Firebase hybrid structured output: one schema, given to each side in its own key.
  function structuredOutputParams(schema) {
    return {
      cloudGenerationConfig: { responseMimeType: "application/json", responseSchema: toCloudSchema(schema) },
      devicePromptOptions: { responseConstraint: schema },
    };
  }

  window.MyLocalAIFirebaseRouting = {
    REASONS,
    FALLBACK,
    nanoAnsweredInstead,
    cloudDidNotAnswer,
    cloudStatusNote,
    ON_DEVICE_CONTEXT_TOKENS,
    estimateTokens,
    fitsOnDevice,
    chooseRequestMode,
    reasonAfterAnswer,
    tooLongForDeviceMessage,
    describeAnswerSource,
    describeTokenUse,
    TOKEN_USE,
    tokenUseSummary,
    formatTokenUse,
    APPROX_SIGN,
    toCloudSchema,
    structuredOutputParams,
  };
})();
