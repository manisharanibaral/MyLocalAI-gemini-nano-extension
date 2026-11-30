/**
 * MyLocalAI — Firebase AI Logic: is on-device Gemini Nano ready?
 *
 * The same availability check the Firebase SDK runs, done here so the UI can explain what's
 * missing. No Firebase calls; providers/firebase-backend.js uses it through
 * window.MyLocalAIFirebaseDevice.
 */
(() => {
  "use strict";

  const TEXT_IO = { expectedInputs: [{ type: "text", languages: ["en"] }], expectedOutputs: [{ type: "text", languages: ["en"] }] };
  const VISION_IO = {
    expectedInputs: [{ type: "text", languages: ["en"] }, { type: "image", languages: ["en"] }],
    expectedOutputs: [{ type: "text", languages: ["en"] }],
  };

  // Returns { status, vision, limits }: status is a LanguageModel.availability() value.
  async function checkDeviceModel() {
    if (typeof LanguageModel === "undefined") return { status: "unavailable", vision: false, limits: null };
    try {
      const vision = await LanguageModel.availability(VISION_IO);
      if (vision === "available") return { status: vision, vision: true, limits: await readDeviceLimits() };
      const text = await LanguageModel.availability(TEXT_IO);
      return { status: text, vision: false, limits: text === "available" ? await readDeviceLimits() : null };
    } catch (e) {
      console.warn("[MyLocalAI] LanguageModel.availability failed:", e.message);
      return { status: "unavailable", vision: false, limits: null };
    }
  }

  // Older Chrome builds have no params(); then the sampling settings keep Chrome's defaults.
  async function readDeviceLimits() {
    try {
      return typeof LanguageModel.params === "function" ? await LanguageModel.params() : null;
    } catch (e) {
      console.warn("[MyLocalAI] LanguageModel.params failed, so Chrome's default sampling is used:", e.message);
      return null;
    }
  }

  window.MyLocalAIFirebaseDevice = { TEXT_IO, VISION_IO, checkDeviceModel };
})();
