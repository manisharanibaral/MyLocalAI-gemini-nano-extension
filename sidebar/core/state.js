// Mutable state shared by the sidebar/ files.
"use strict";

// ===================== STATE =====================
let lastNanoError = "";
let session = null;        // Gemini Nano session for the current chat (a clone of nanoBaseSession)
// Chrome's guidance: create one session holding only the system prompt, then clone() it per chat.
// Cloning is much faster than create(), so "New chat" no longer reloads the model.
let nanoBaseSession = null;
let nanoBaseSystemPrompt = ""; // the system prompt nanoBaseSession was created with
let nanoContextTrimmed = false; // set when Nano dropped old turns to fit its context window
let abortController = null;
let chatHistory = [];        // Messages for the current session
let chatSessions = [];       // Array of all saved sessions
let savedPromptList = [];    // Array of saved system prompts
// The system prompt in effect: the text box as of the last Apply. Every backend reads this, so
// an edit (or a picked saved prompt) changes nothing until Apply & Restart.
let appliedSystemPrompt = "";
// The "Answer length" in effect (a key of ANSWER_LENGTHS); like the prompt, it changes on Apply.
let appliedAnswerLength = DEFAULT_ANSWER_LENGTH;
let currentSessionId = Date.now().toString();
// "nano" | "ollama" | externalProvider.id | null. Changed only through connectBackend() /
// disconnectBackend() (core/backend-state.js), which keep it in step with backendState.
let activeBackend = null;
let currentContextText = ""; // Context from selected text (at most MAX_CONTEXT_CHARS)
let currentContextCut = null; // { kept, total } when the selection was longer than the cap
// Name of the file the context was read from (attachments/files.js); "" when it is selected text.
let currentContextFile = "";
// Where currentContextText came from: "selection" | "file" | "page" (attachments/page-text.js).
// For "page", currentContextFile holds the page title.
let currentContextSource = "selection";
let attachedImages = [];     // Base64 JPEGs waiting to be sent (several for a full-page screenshot)
let attachedImagesNote = ""; // tells the model how the images relate; sent along with them
// While a full-page screenshot is being taken (panelState "capturing"): { cancel, stop } AbortControllers.
// cancel throws the pictures away; stop keeps the ones taken so far.
let pageCapture = null;
// Set while the pending images are parts of one page: { title, parts, captured, total, stopped }.
// parts holds each image's position on the page, so the note stays true after removals.
let attachedPage = null;
let modelSupportsVision = false;
let modelSupportsThinking = false;
let isOllamaModelValid = true;
// Token counts Ollama reported for the latest reply: { chatId, input, output }. chatId keeps
// one chat's counts from showing in the footer of another.
let lastOllamaUsage = null;
let isAutoScrollEnabled = true;
let lastScrollTop = 0;
let scrollQueued = false;
let markdownRendererCache; // undefined = not built yet
const pendingRenders = new WeakMap();
// The latest text streamed into each answer bubble, so a stopped answer can be saved as written.
const streamedText = new WeakMap();
let listenersInitialized = false;
let idleUnloadTimer = null;     // fires unloadModel() after a quiet period
let modelSwitcher = null;       // the prompt-bar model pill (features/model-switcher.js), set up once
let nanoVariantSessions = []; // per-answer Nano sessions of the latest multi-answer reply
let lastAutoScreenshotUrl = ""; // page last auto-captured, so the same page isn't re-added
// Who put the pending images there, so automatic screenshots never replace the user's own:
//   "none" (nothing pending) | "auto" (an automatic tab screenshot; a newer one may replace it)
//   | "user" (picked, pasted, captured on request or trimmed by the user).
// Changed only by setAttachedImages / removeAttachedImage / clearAttachedImage (attachments/images.js),
// so it is "none" exactly when attachedImages is empty.
let attachmentSource = "none";
