/**
 * MyLocalAI — Firebase AI Logic: what the panel says when the hybrid backend could not start.
 *
 * Pure text, chosen by the setup error code that providers/firebase-backend.js records
 * (FIREBASE_NOT_CONFIGURED, DEVICE_NEEDS_GESTURE, DEVICE_UNAVAILABLE, or any other message).
 */
(() => {
  "use strict";

  const { isCloudAllowed } = window.MyLocalAIFirebaseSettings;

  function setupErrorTitle(lastSetupError) {
    return lastSetupError === "FIREBASE_NOT_CONFIGURED" ? "Firebase Not Configured" : "Gemini Nano Not Available";
  }

  function setupHelpLines(lastSetupError) {
    if (lastSetupError === "FIREBASE_NOT_CONFIGURED") {
      return [
        "Add your Firebase web app config:",
        "1. Copy firebase-settings.example.js to firebase-settings.local.js",
        "2. Fill in the config from Firebase console → Project settings → Your apps",
        "3. Run: node scripts/build.mjs firebase-hybrid",
        "4. Reload the extension, then click Retry",
      ];
    }
    if (lastSetupError === "DEVICE_NEEDS_GESTURE") {
      return ["Gemini Nano is ready to download. Click Retry to start the download (Chrome needs a click)."];
    }
    if (lastSetupError === "DEVICE_UNAVAILABLE") {
      return [
        "On-device Gemini Nano isn't available in this Chrome, and cloud fallback is off.",
        "",
        "Needs Chrome desktop 139+ with chrome://flags/#prompt-api-for-gemini-nano-multimodal-input enabled.",
        isCloudAllowed()
          ? "Or allow the cloud fallback below: your messages are then sent to Google's Gemini API."
          : "Cloud & internet is off. Allowing the cloud fallback below turns it back on and sends your messages to Google's Gemini API.",
      ];
    }
    return [`Firebase AI Logic could not start: ${lastSetupError || "unknown error"}`];
  }

  window.MyLocalAIFirebaseHelp = { setupErrorTitle, setupHelpLines };
})();
