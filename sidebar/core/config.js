// Edition config, defaults and limits. Nothing here changes while the panel runs.
"use strict";

// ===================== EDITION CONFIG =====================
// config.js decides which backends this build may use (see scripts/build.mjs).
const CONFIG = window.MYLOCALAI_CONFIG || {};
const ENABLED_BACKENDS = Array.isArray(CONFIG.backends) && CONFIG.backends.length
  ? CONFIG.backends
  : ["nano", "ollama"];
const nanoEnabled = ENABLED_BACKENDS.includes("nano");
const ollamaEnabled = ENABLED_BACKENDS.includes("ollama");
// The first enabled backend that a provider file registered (null in the Nano/Ollama editions).
const externalProvider = ENABLED_BACKENDS
  .map((id) => window.MYLOCALAI_PROVIDERS?.[id])
  .find(Boolean) || null;

// Single source of truth for Ollama defaults (the settings inputs are filled from these).
const DEFAULT_OLLAMA_MODEL = "gemma4:e4b";
const DEFAULT_OLLAMA_URL = "http://localhost:11434";

const getOllamaModel = () => ollamaModelInput.value.trim() || DEFAULT_OLLAMA_MODEL;
const getOllamaUrl = () => ollamaUrlInput.value.trim() || DEFAULT_OLLAMA_URL;

const REQUEST_TIMEOUT_MS = 15000;
const GENERATION_TIMEOUT_MS = 120000;
const MAX_CHAT_MESSAGES = 100;

// Ollama's context window, sent as options.num_ctx. Without it Ollama uses its own small
// default and silently cuts the start of an overlong prompt, which holds the system prompt.
// The history sent is trimmed to fit this (see ollama-request.js), so nothing is cut there.
const OLLAMA_CONTEXT_TOKENS = 8192;
// Room kept for the reply when "Answer length" is Long (no num_predict cap).
const OLLAMA_REPLY_RESERVE_TOKENS = 2048;
// A rough cost per image; vision models use about 256 (Gemma) to 576 (LLaVA) tokens each.
const OLLAMA_TOKENS_PER_IMAGE = 600;
// Characters per token, used to turn a token budget into characters for Ollama only (Nano is
// measured with its own tokenizer, see nanoMeasure). Ollama has no endpoint that counts tokens
// before a request, and the count it reports afterwards (prompt_eval_count) can leave out a
// prefix it reused from its cache, so it is not a safe way to calibrate this. English averages about 4; 3 stays on the safe side for
// code and other languages.
const CHARS_PER_TOKEN = 3;

// "Thinking" setting (Ollama models that can reason before answering). On by default, as
// reasoning gives better answers; the user can turn it off when short chats feel slow.
// Models that cannot think are unaffected (see ollamaThinkingEnabled).
const DEFAULT_OLLAMA_THINKING = "on";
const MAX_SAVED_SESSIONS = 50;
const MAX_SAVED_PROMPTS = 5;
// The model stays in RAM for as long as a session/loaded model exists, so release it when idle.
// The user picks the delay in settings (minutes). 0 is the default: never unload while the
// panel is open, matching Chrome's own behaviour (Chrome only frees it after the panel closes).
const DEFAULT_IDLE_UNLOAD_MINUTES = 0;
const getIdleUnloadMs = () => (parseInt(idleUnloadSelect.value, 10) || 0) * 60 * 1000;

// How many alternative answers one message generates in parallel ("Responses at once").
// Each extra answer is another full generation, so the cap keeps memory and wait bounded.
const DEFAULT_RESPONSE_COUNT = 1;
const MAX_RESPONSE_COUNT = 5;

// Tab screenshots ("Tab screenshot" setting):
//   open   - when the panel opens (or New chat), put the open website in the prompt bar,
//            skipping search results and browser/home pages
//   follow - keep the prompt bar in step with the tab: every page switched to or loaded
//   manual - only when the user picks "Screenshot this tab" from the + menu
const DEFAULT_TAB_SCREENSHOT_MODE = "open";
const TAB_CHANGE_SETTLE_MS = 600;
// captureVisibleTab needs host access. It is optional so installing the extension
// (especially the Nano edition) asks for no site access; Chrome prompts on first use.
const TAB_ACCESS = { origins: ["<all_urls>"] };
// Uploads stay small to save memory; screenshots get more pixels so page text stays readable.
const MAX_UPLOAD_IMAGE_SIDE = 800;
const MAX_SCREENSHOT_SIDE = 1280;

// Selected text sent as context ("Use selection as MyLocalAI context"). About 2k tokens:
// enough for a few long paragraphs, small enough that a whole selected page does not fill
// Gemini Nano's context window on the first message and force a new chat.
const MAX_CONTEXT_CHARS = 8000;

// Attached files (attachments/files.js). Their text goes through the same MAX_CONTEXT_CHARS cap;
// these limits only keep a huge file from freezing the panel while it is read.
const MAX_ATTACH_FILE_BYTES = 25 * 1024 * 1024;
// "Add page text" (attachments/page-text.js): the most of a page put in the editor. The user
// trims it there; MAX_CONTEXT_CHARS still caps what is sent. This only keeps a huge page
// (a whole book, an endless feed) from freezing the dialog.
const MAX_PAGE_TEXT_CHARS = 100000;
const MAX_PDF_PAGES = 200;

// "Answer length" setting. maxTokens is a hard stop where the backend has one (Ollama's
// num_predict, Firebase cloud's maxOutputTokens; null = the model's own limit). Chrome's
// Prompt API has no such option, so the hint added to the system prompt is what keeps
// Gemini Nano (and the Firebase on-device route) short. The hint asks for less than the
// cap, so the model normally finishes on its own before the hard stop cuts it off.
const ANSWER_LENGTHS = {
  short: { maxTokens: 400, hint: "Keep every answer short: at most a few sentences or a brief list." },
  normal: { maxTokens: 1500, hint: "" },
  long: { maxTokens: null, hint: "Give thorough, detailed answers when the question calls for it." },
};
const DEFAULT_ANSWER_LENGTH = "normal";
// Ollama counts a thinking model's reasoning against num_predict, so without this extra
// room a Short cap could be spent before the visible answer even starts.
const THINKING_TOKEN_ALLOWANCE = 2048;

// Sent with every message (and every Firebase call), so every token here costs memory on
// Nano's small context window. Keep it short; add rules only if they change answers.
const DEFAULT_SYSTEM_PROMPT = `You are MyLocalAI, a helpful, accurate assistant.
- Answer first, then add only useful detail.
- Base answers on any shared context, page or image; say if it lacks the answer.
- If unsure, say so. Never invent facts, numbers, links or quotes.
- If the request is unclear, ask one short question.
- Reply in the user's language.
- Use Markdown: ## headings for long answers, numbered steps, bullet lists, tables for comparisons, fenced code with a language tag.`;
// Wraps the model's name in the line getSystemPrompt adds (modelIdentityLine in core/settings.js).
const MODEL_IDENTITY_PREFIX = "About you: MyLocalAI is this Chrome extension; the model answering is";
const MODEL_IDENTITY_SUFFIX = "If asked what model you are, what your name is, or who made you, say so plainly; otherwise do not mention it.";

// ===================== MEMORY (facts the user lets MyLocalAI keep) =====================
// Every memory is added to the system prompt, so these caps keep it small enough for Gemini
// Nano's context window: at most ~6,000 characters (~2,000 tokens) however many there are.
// Most facts are short ("Job: Works as a nurse."), so 80 of them fit the character budget.
const MAX_MEMORIES = 80;
const MAX_MEMORY_TOTAL_CHARS = 6000;
const MAX_MEMORY_TITLE_CHARS = 60;
const MAX_MEMORY_DESCRIPTION_CHARS = 240;
// The memory tool's "Saved" list shows each memory's title; one without a title shows its
// description cut to this length. Enough to spot a duplicate or pick an id, at few tokens.
const MAX_SAVED_MEMORY_HINT_CHARS = 60;
// Only this much of a message is shown to the memory tool; long pastes are rarely about the user.
const MAX_MEMORY_INPUT_CHARS = 1000;
// How long the memory tool waits for its JSON answer. It runs after the reply, so waiting
// costs the user nothing. It must outlast a provider's own cloud deadline plus its retry on
// Gemini Nano (Firebase gives a cloud model 60 s): a shorter wait cancelled slow cloud models
// such as gemini-4-hydrogen before they answered, and nothing was saved.
const MEMORY_TOOL_TIMEOUT_MS = 120000;

// ===================== AUTO-COMPACT (long chats) =====================
// Past either limit, a chat's older messages are summarised by the model (chat/compaction.js),
// so a long chat keeps its early context instead of losing the oldest messages. 10,000
// characters (~3k tokens) fits every backend's history budget: Firebase keeps 12,000
// characters / 20 messages, Nano about half its free context, Ollama what num_ctx leaves.
const CHAT_COMPACT_AT_CHARS = 10000;
const CHAT_COMPACT_AT_MESSAGES = 20;
// The newest messages are kept as they are (always at least the latest question and answer).
const CHAT_COMPACT_KEEP_MESSAGES = 6;
const CHAT_COMPACT_KEEP_CHARS = 4000;
const CHAT_SUMMARY_MAX_CHARS = 1500;
// What one summary request reads: each message is cut to this, and the whole transcript too,
// so the request fits Gemini Nano's context window.
const CHAT_COMPACT_TURN_CHARS = 1500;
const CHAT_COMPACT_INPUT_CHARS = 12000;
// Writing a summary takes a small on-device model longer than a memory tool call.
const CHAT_COMPACT_TIMEOUT_MS = 60000;
// After a failed summary, this many more messages must arrive before it is tried again, so a
// model that can't summarise doesn't add a long wait to every message.
const CHAT_COMPACT_RETRY_MESSAGES = 6;
