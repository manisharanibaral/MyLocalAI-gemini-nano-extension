// Attaching files (sidebar/attachments/files.js, pdf-text.js) and the vendored pdf.js.
// Part of tests/regression-checks.mjs: static checks over the source files, no browser.
// The behaviour is tested against the booted panel in tests/panel/attach-files.mjs.
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { functionBody, read, sidebarHtml, sidebarJs } from "../helpers/sources.mjs";

const root = new URL("../../", import.meta.url);

// pdf.js must ship inside the extension (no remote scripts in MV3). tools/pdf-bundle copies it.
for (const name of ["pdf.min.js", "pdf.worker.min.js"]) {
  const url = new URL(`vendor/pdfjs/${name}`, root);
  assert.ok(existsSync(url), `vendor/pdfjs/${name} is missing: run "cd tools/pdf-bundle && npm install && npm run build"`);
  assert.ok(statSync(url).size > 10_000, `vendor/pdfjs/${name} looks truncated`);
}
const pdfPackage = JSON.parse(read("tools/pdf-bundle/package.json"));
assert.match(pdfPackage.dependencies["pdfjs-dist"], /^\d+\.\d+\.\d+$/, "pdfjs-dist is pinned to an exact version");

const readPdf = functionBody(sidebarJs, "readPdfText");
assert.match(readPdf, /isEvalSupported: false/, "pdf.js must not use eval: the extension CSP forbids it");
assert.match(readPdf, /MAX_PDF_PAGES/, "a huge PDF is read only up to MAX_PDF_PAGES");
assert.match(readPdf, /finally[\s\S]*loadingTask\.destroy\(\)/, "the PDF is always freed (the loading task owns the worker)");
assert.match(functionBody(sidebarJs, "loadPdfjs"), /document\.baseURI/, "pdf.js is resolved against sidebar.html");

// One way in: the picker and drag & drop both go through attachFile().
assert.ok(sidebarHtml.indexOf("sidebar/attachments/images.js") < sidebarHtml.indexOf("sidebar/attachments/files.js"),
  "files.js loads after images.js, whose processImage it calls");
const setup = functionBody(sidebarJs, "setupEventListeners");
assert.match(setup, /fileUpload\.accept = ATTACH_FILE_ACCEPT/);
assert.match(setup, /attachFile\(e\.target\.files\[0\]\)/, "the picker goes through attachFile");
assert.match(setup, /attachFile\(getFirstDroppedFile\(e\.dataTransfer\)\)/, "a drop goes through attachFile");

// Reading a file is a panel state, so Send cannot race it, and it always ends in idle.
const attachText = functionBody(sidebarJs, "attachTextFile");
assert.match(attachText, /setPanelState\("reading"\)[\s\S]*finally \{[\s\S]*setPanelState\("idle"\)/);
assert.match(read("sidebar/core/panel-state.js"), /idle: \["capturing", "reading", "generating"\][\s\S]*reading: \["idle"\]/);

// File text never reaches the page as HTML: the card and the quote use textContent.
assert.match(functionBody(sidebarJs, "setContextText"), /contextTextEl\.textContent = /);
assert.match(functionBody(sidebarJs, "createSelectedTextQuote"), /body\.textContent = text/);
