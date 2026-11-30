// Files picked, dropped or pasted into the prompt bar. Each kind goes where the models can read it:
//
//   kind       what the model gets                        needs
//   image      the picture (PNG, JPEG, WebP, GIF…)        a model that can see images
//   svg        the picture, drawn to a JPEG               (no vision: its XML source as text)
//   pdf        its text, read on-device (pdf-text.js)     any model
//   html       its visible text                           any model
//   markdown   the text as written                        any model
//   text       the text as written                        any model
//
// Why text: Gemini Nano takes text, images and audio; Ollama takes text plus images on vision
// models; Firebase's on-device route takes text plus JPEG/PNG. None of them reads a PDF or an HTML
// file on-device, so the panel turns those into text, which every backend can use.
// Text lands in the same context card as selected text (ui/prompt-bar.js).
"use strict";

const FILE_KINDS_BY_EXTENSION = {
  png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image", bmp: "image", avif: "image",
  svg: "svg",
  pdf: "pdf",
  html: "html", htm: "html",
  md: "markdown", markdown: "markdown",
  txt: "text", text: "text",
};

// What the file picker offers; anything else is still refused by fileKind().
const ATTACH_FILE_ACCEPT = "image/*,.svg,.pdf,application/pdf,.html,.htm,text/html,.md,.markdown,text/markdown,.txt,text/plain";

// The extension wins over the MIME type: browsers often give .md files no type at all, or
// "application/octet-stream".
function fileKind(file) {
  const dot = file.name.lastIndexOf(".");
  const extension = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : "";
  if (FILE_KINDS_BY_EXTENSION[extension]) return FILE_KINDS_BY_EXTENSION[extension];

  const type = (file.type || "").toLowerCase();
  if (type === "image/svg+xml") return "svg";
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf") return "pdf";
  if (type === "text/html") return "html";
  if (type === "text/markdown") return "markdown";
  if (type === "text/plain") return "text";
  return "unsupported";
}

// The one entry point for the file picker and drag & drop.
async function attachFile(file) {
  if (!file) return;
  const kind = fileKind(file);
  if (kind === "unsupported") {
    showAttachNotice(`Can't read "${file.name}". Attach an image, SVG, PDF, TXT, MD or HTML file.`);
    return;
  }
  if (file.size > MAX_ATTACH_FILE_BYTES) {
    showAttachNotice(`"${file.name}" is too big (over ${Math.round(MAX_ATTACH_FILE_BYTES / 1024 / 1024)} MB).`);
    return;
  }
  if (kind === "image" || (kind === "svg" && canAttachImages())) {
    attachImageFile(file);
    return;
  }
  await attachTextFile(file, kind);
}

function attachImageFile(file) {
  if (!canAttachImages()) {
    showAttachNotice("This model can't read images. Pick one that can, or attach a text file.");
    return;
  }
  // An SVG without a MIME type would be refused by processImage, which only takes image/*.
  const image = file.type ? file : new File([file], file.name, { type: "image/svg+xml" });
  processImage(image);
}

// panelState "reading" blocks Send until the text is in the context card, so a message never
// goes out without the file the user just attached.
async function attachTextFile(file, kind) {
  if (panelState !== "idle") {
    showAttachNotice("Wait until the panel is idle, then attach the file again.");
    return;
  }
  setPanelState("reading");
  updateSendButton();
  showAttachNotice(`Reading ${file.name}…`, { sticky: true });
  try {
    const { text, note } = await readFileText(file, kind);
    if (!text.trim()) {
      showAttachNotice(kind === "pdf"
        ? `"${file.name}" has no text to read (it may be a scanned PDF). Try "Screenshot this tab" on it instead.`
        : `"${file.name}" is empty.`);
      return;
    }
    setContextFromFile(text, file.name);
    if (note) showAttachNotice(note);
    else hideAttachNotice();
  } catch (err) {
    logWarn(`Could not read ${file.name}:`, err);
    showAttachNotice(`Could not read "${file.name}": ${err.message}`);
  } finally {
    setPanelState("idle");
    fileUpload.value = ""; // picking the same file again must fire "change" again
    updateSendButton();
  }
}

// Returns { text, note }. note tells the user about anything left out.
async function readFileText(file, kind) {
  if (kind === "pdf") {
    const { text, pagesRead, totalPages } = await readPdfText(file);
    const note = pagesRead < totalPages ? `Read the first ${pagesRead} of ${totalPages} pages of ${file.name}.` : "";
    return { text, note };
  }
  const raw = await file.text();
  if (kind === "html") return { text: htmlToText(raw), note: "" };
  return { text: raw, note: "" };
}

// The text a reader would see: scripts, styles and inline SVG drawings are dropped, the title
// is kept as the first line, and runs of blank lines are squeezed.
function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, noscript, template, svg").forEach((el) => el.remove());
  const title = (doc.title || "").trim();
  const body = (doc.body?.textContent || "")
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return title && !body.startsWith(title) ? `${title}\n\n${body}` : body;
}

// ===================== NOTICE UNDER THE PROMPT BAR =====================
// A short line that says why a file was refused, or that one is being read.
const ATTACH_NOTICE_MS = 6000;
let attachNoticeTimer = null;

function showAttachNotice(message, { sticky = false } = {}) {
  clearTimeout(attachNoticeTimer);
  attachNoteEl.textContent = message;
  attachNoteEl.classList.remove("hidden");
  if (!sticky) attachNoticeTimer = setTimeout(hideAttachNotice, ATTACH_NOTICE_MS);
}

function hideAttachNotice() {
  clearTimeout(attachNoticeTimer);
  attachNoteEl.classList.add("hidden");
  attachNoteEl.textContent = "";
}

// The first file in a drop: dropping several still attaches only one, like the picker.
function getFirstDroppedFile(dataTransfer) {
  return dataTransfer?.files?.[0] || null;
}
