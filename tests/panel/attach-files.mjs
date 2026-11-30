// Attaching files (sidebar/attachments/files.js): images and SVG go to vision models as pictures;
// PDF, HTML, Markdown and plain text become text context that every model can read.
// Part of tests/structure-checks.mjs: runs the booted panel against the fake Ollama.
import assert from "node:assert/strict";
import { bootPanel, until } from "../helpers/fake-panel.mjs";
import { fakeOllama } from "./fake-models.mjs";

// A DOMParser that is just good enough for htmlToText: the fake panel's own returns an empty body.
class TinyHtmlParser {
  parseFromString(html) {
    let kept = html;
    const title = (/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "";
    return {
      title,
      querySelectorAll: (selector) => selector.split(",").map((s) => s.trim()).map((tag) => ({
        remove: () => {
          kept = kept.replace(new RegExp(`<${tag}[\\s\\S]*?</${tag}>`, "gi"), "");
        },
      })),
      get body() {
        const inner = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(kept) || [])[1] ?? kept;
        return { textContent: inner.replace(/<[^>]+>/g, ""), childNodes: [] }; // childNodes: setSafeHtml
      },
    };
  }
}

async function ollamaPanel(capabilities = []) {
  const ollama = fakeOllama({ capabilities });
  const panel = bootPanel({ globals: { fetch: ollama.fetch, File, DOMParser: TinyHtmlParser } });
  await until(() => panel.evaluate("activeBackend") === "ollama", "the Ollama backend");
  return { ollama, panel };
}

const file = (name, text, type = "") => new File([text], name, { type });
const hidden = (panel, selector) => panel.element(selector).classList.contains("hidden");

// ===================== WHICH KIND EACH FILE IS =====================
{
  const { panel } = await ollamaPanel();
  panel.evaluate("globalThis.kindOf = (name, type) => fileKind(new File(['x'], name, { type }))");
  const cases = [
    ["photo.PNG", "", "image"], ["shot.jpeg", "image/jpeg", "image"], ["pic", "image/webp", "image"],
    ["logo.svg", "", "svg"], ["drawing", "image/svg+xml", "svg"],
    ["paper.pdf", "", "pdf"], ["scan", "application/pdf", "pdf"],
    ["page.html", "", "html"], ["page.htm", "text/html", "html"],
    // .md often comes with no type or a generic one: the extension decides.
    ["notes.md", "application/octet-stream", "markdown"], ["README.markdown", "", "markdown"],
    ["todo.txt", "", "text"], ["log", "text/plain", "text"],
    ["archive.zip", "application/zip", "unsupported"], ["noextension", "", "unsupported"],
  ];
  for (const [name, type, kind] of cases) {
    assert.equal(panel.evaluate(`kindOf(${JSON.stringify(name)}, ${JSON.stringify(type)})`), kind, `${name} (${type || "no type"})`);
  }
  assert.match(panel.element("#file-upload").accept, /\.pdf/, "the picker offers PDFs");
  assert.match(panel.element("#file-upload").accept, /\.md/, "and Markdown");
}

// ===================== A TEXT MODEL STILL TAKES FILES, NOT IMAGES =====================
{
  const { ollama, panel } = await ollamaPanel(); // no vision
  assert.equal(hidden(panel, "#attach-wrap"), false, "the + menu shows without vision: files work with any model");
  assert.equal(hidden(panel, "#btn-screenshot-tab"), true, "but the screenshot items need vision");
  assert.equal(hidden(panel, "#btn-screenshot-page"), true);

  panel.evaluate("globalThis.picked = new File(['# Plan\\n\\nShip it on Friday.'], 'notes.md')");
  await panel.evaluate("attachFile(picked)");
  assert.equal(panel.evaluate("panelState"), "idle", "reading ends back in idle");
  assert.equal(panel.evaluate("currentContextFile"), "notes.md");
  assert.match(panel.element("#context-text").textContent, /^notes\.md · "# Plan Ship it on Friday\."$/, "the card names the file");

  await panel.evaluate('sendMessage("when do we ship?")');
  const sent = ollama.chatBodies.at(-1).messages.at(-1).content;
  assert.match(sent, /^Context \(from the file "notes\.md"\):\n"""\n# Plan\n\nShip it on Friday\.\n"""/, "the model is told which file it reads");
  assert.match(sent, /User Question:\nwhen do we ship\?$/);
  const saved = panel.evaluate("chatHistory[0]");
  assert.equal(saved.contextFile, "notes.md", "history remembers the file name");
  const bubble = panel.element("#messages").children.find((msg) => msg.className === "msg user").children[1];
  assert.equal(bubble.children[0].children[0].textContent, "File · notes.md", "the chat labels the quote with the file");
  assert.equal(panel.evaluate("currentContextFile"), "", "sending clears the file context");

  // An image with a text-only model is refused with a reason, never dropped silently.
  panel.evaluate("globalThis.processed = []; processImage = (f) => processed.push(f.name)");
  await panel.evaluate("attachFile(new File(['x'], 'cat.png', { type: 'image/png' }))");
  assert.equal(panel.evaluate("processed.length"), 0);
  assert.match(panel.element("#attach-note").textContent, /can't read images/);
  assert.equal(hidden(panel, "#attach-note"), false);

  // Without vision an SVG is read as its XML source, which a text model understands.
  await panel.evaluate(`attachFile(new File(['<svg><circle r="4"/></svg>'], 'dot.svg', { type: 'image/svg+xml' }))`);
  assert.equal(panel.evaluate("currentContextText"), '<svg><circle r="4"/></svg>');
  assert.equal(panel.evaluate("processed.length"), 0);

  await panel.evaluate("attachFile(new File(['PK'], 'archive.zip'))");
  assert.match(panel.element("#attach-note").textContent, /Can't read "archive\.zip"/, "unsupported files say what is supported");
}

// ===================== A VISION MODEL GETS IMAGES AND SVG AS PICTURES =====================
{
  const { panel } = await ollamaPanel(["vision"]);
  assert.equal(hidden(panel, "#btn-screenshot-tab"), false, "screenshots are offered with vision");
  panel.evaluate("globalThis.processed = []; processImage = (f) => processed.push(f.type)");
  await panel.evaluate("attachFile(new File(['x'], 'cat.png', { type: 'image/png' }))");
  await panel.evaluate("attachFile(new File(['<svg/>'], 'logo.svg'))");
  assert.equal(panel.evaluate("processed.join()"), "image/png,image/svg+xml", "an untyped SVG is given its type so processImage takes it");
  assert.equal(panel.evaluate("currentContextText"), "", "pictures do not become text");
}

// ===================== HTML BECOMES ITS VISIBLE TEXT =====================
{
  const { panel } = await ollamaPanel();
  const html = "<html><head><title>Release notes</title><style>p{}</style></head><body><h1>v2</h1>\n\n\n\n<p>Faster   start.</p><script>steal()</script></body></html>";
  await panel.evaluate(`attachFile(new File([${JSON.stringify(html)}], 'notes.html'))`);
  assert.equal(panel.evaluate("currentContextText"), "Release notes\n\nv2\n\nFaster start.", "title first, no script or style, blank lines squeezed");
}

// ===================== PDF: READ ON-DEVICE, WITH THE READING STATE =====================
{
  const { ollama, panel } = await ollamaPanel();
  // pdf.js itself is not loaded in the fake panel; readPdfText is replaced by one the test controls.
  panel.evaluate(`globalThis.finishPdf = null;
    readPdfText = () => new Promise((resolve) => { finishPdf = resolve; })`);
  const attaching = panel.evaluate("attachFile(new File(['%PDF'], 'report.pdf', { type: 'application/pdf' }))");
  await until(() => panel.evaluate("finishPdf") !== null, "the PDF read to start");
  assert.equal(panel.evaluate("panelState"), "reading", "the panel is reading the file");
  assert.equal(panel.element("#btn-send").disabled, true, "Send waits for the file");
  await panel.evaluate('sendMessage("too early")');
  assert.equal(ollama.chatBodies.length, 0, "nothing is sent while the file is read");
  await panel.evaluate("attachFile(new File(['x'], 'other.txt'))");
  assert.match(panel.element("#attach-note").textContent, /Wait until the panel is idle/, "a second file waits too");

  panel.evaluate('finishPdf({ text: "Quarterly revenue grew.", pagesRead: 200, totalPages: 250 })');
  await attaching;
  assert.equal(panel.evaluate("panelState"), "idle");
  assert.equal(panel.evaluate("currentContextText"), "Quarterly revenue grew.");
  assert.match(panel.element("#attach-note").textContent, /first 200 of 250 pages/, "the user is told pages were left out");

  // A scanned PDF has no text layer: say so and suggest a screenshot.
  panel.evaluate("clearContext(); readPdfText = async () => ({ text: '', pagesRead: 1, totalPages: 1 })");
  await panel.evaluate("attachFile(new File(['%PDF'], 'scan.pdf'))");
  assert.equal(panel.evaluate("currentContextText"), "");
  assert.match(panel.element("#attach-note").textContent, /scanned PDF/);

  // A broken PDF is reported and the panel returns to idle.
  panel.evaluate("readPdfText = async () => { throw new Error('Invalid PDF structure') }");
  await panel.evaluate("attachFile(new File(['nope'], 'broken.pdf'))");
  assert.equal(panel.evaluate("panelState"), "idle");
  assert.match(panel.element("#attach-note").textContent, /Could not read "broken\.pdf": Invalid PDF structure/);
  panel.logs.warn.length = 0; // logged on purpose

  // pdf.js text runs become lines.
  const items = [{ str: "Title", hasEOL: true }, { str: "first ", hasEOL: false }, { str: "line  ", hasEOL: true }, { str: "", hasEOL: true }, { str: "", hasEOL: true }, { str: "end" }];
  assert.equal(panel.evaluate(`pdfItemsToText(${JSON.stringify(items)})`), "Title\nfirst line\n\nend");
}

console.log("Attach file checks passed");
