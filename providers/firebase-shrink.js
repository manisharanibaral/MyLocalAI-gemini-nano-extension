/**
 * MyLocalAI — Firebase AI Logic: shrink a long page on the device before it would go to the cloud.
 *
 * On-device Gemini Nano takes about 9k tokens. A message with a long page or selection used to go
 * straight to the cloud ("On-device first") or be refused ("On-device only"). Chrome's built-in
 * Summarizer API runs on this computer too, so the page is summarised here first; when the result
 * fits, Nano answers it and nothing leaves the device. If anything is missing (no Summarizer, the
 * user's own typed text is the long part, the summary is still too long), the request goes on
 * exactly as before. providers/firebase-backend.js uses this through window.MyLocalAIFirebaseShrink.
 */
(() => {
  "use strict";

  // Same marker as USER_QUESTION_MARKER in sidebar/chat/session-storage.js (tests/firebase-checks.mjs
  // checks they match): page or selected text comes before it, the typed question after it.
  // Only the text before it is summarised: the user's own words are never rewritten.
  const QUESTION_MARKER = "User Question:\n";

  const SUMMARIZER_OPTIONS = {
    type: "key-points",
    format: "markdown",
    length: "long",
    expectedInputLanguages: ["en"],
    outputLanguage: "en",
  };
  // Characters per Summarizer call when it can't say its own input limit (inputQuota).
  const FALLBACK_CHUNK_CHARS = 12000;
  // Same cautious estimate as firebase-routing.js: 3 characters per token.
  const CHARS_PER_TOKEN = 3;
  // A huge page would mean many slow on-device calls; past this many, the cloud route is faster.
  const MAX_CHUNKS = 8;

  // Splits "<page>\n\nUser Question:\n<question>" into its two parts; null without the marker.
  function splitPageAndQuestion(content) {
    const text = String(content ?? "");
    const at = text.lastIndexOf(QUESTION_MARKER);
    if (at < 0) return null;
    return { page: text.slice(0, at).trim(), question: text.slice(at + QUESTION_MARKER.length) };
  }

  // Cuts at paragraph breaks where possible, so a chunk doesn't end mid-sentence.
  function chunkText(text, maxChars) {
    const chunks = [];
    let rest = text;
    while (rest.length > maxChars) {
      const breakAt = rest.lastIndexOf("\n", maxChars);
      const cut = breakAt > maxChars / 2 ? breakAt : maxChars;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) chunks.push(rest);
    return chunks;
  }

  // "downloadable" is fine during a send: the click that sent it is the user gesture Chrome needs.
  async function summarizerReady() {
    if (typeof Summarizer === "undefined") return false;
    try {
      const status = await Summarizer.availability(SUMMARIZER_OPTIONS);
      if (status === "available") return true;
      return (status === "downloadable" || status === "downloading") && Boolean(navigator.userActivation?.isActive);
    } catch (err) {
      console.warn("[MyLocalAI] Summarizer.availability failed; the long text goes on unchanged:", err.message);
      return false;
    }
  }

  async function summarizePage(page, question, signal) {
    const summarizer = await Summarizer.create({ ...SUMMARIZER_OPTIONS, sharedContext: `The reader then asks: ${question}`, signal });
    try {
      const chunkChars = summarizer.inputQuota > 0 ? summarizer.inputQuota * CHARS_PER_TOKEN : FALLBACK_CHUNK_CHARS;
      const chunks = chunkText(page, chunkChars);
      if (chunks.length > MAX_CHUNKS) return null;
      const parts = [];
      for (const chunk of chunks) parts.push(await summarizer.summarize(chunk, { signal }));
      return parts.join("\n\n");
    } finally {
      summarizer.destroy?.();
    }
  }

  // A failed summary must not fail the answer: the request then goes on as if there were no
  // Summarizer. Stop (AbortError) is passed on, so the answer stops as it would anyway.
  async function summarizeOrNull(page, question, signal) {
    try {
      return await summarizePage(page, question, signal);
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      console.warn("[MyLocalAI] On-device summary failed; the long text goes on unchanged:", err.message);
      return null;
    }
  }

  // Returns the history with the last message's page replaced by its on-device summary, or null
  // when that is not possible or still does not fit (fits(history) says, using the router's rule).
  async function shrinkLastPage({ history, fits, signal, onProgress }) {
    const last = history.at(-1);
    const parts = last?.role === "user" ? splitPageAndQuestion(last.content) : null;
    if (!parts?.page || !(await summarizerReady())) return null;
    onProgress?.();
    const summary = await summarizeOrNull(parts.page, parts.question, signal);
    if (!summary) return null;
    const content = `Summary of the attached text, made on this device because the full text is too long:\n${summary}\n\n${QUESTION_MARKER}${parts.question}`;
    const shorter = [...history.slice(0, -1), { ...last, content }];
    return fits(shorter) ? shorter : null;
  }

  window.MyLocalAIFirebaseShrink = { QUESTION_MARKER, MAX_CHUNKS, splitPageAndQuestion, chunkText, shrinkLastPage };
})();
