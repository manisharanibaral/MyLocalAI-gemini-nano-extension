// Pulls the text out of a PDF on-device with pdf.js (vendor/pdfjs/, copied there by
// tools/pdf-bundle). Gemini Nano, Ollama and Firebase's on-device route cannot read PDFs, so
// every backend gets the PDF's text instead, and the file never leaves the computer to be read.
"use strict";

const PDFJS_PATH = "vendor/pdfjs/pdf.min.js";
const PDFJS_WORKER_PATH = "vendor/pdfjs/pdf.worker.min.js";

// pdf.js is about 1.7 MB, so it is imported on the first PDF only. A failed import is
// forgotten, so the next PDF tries again.
let pdfjsImport = null;

function loadPdfjs() {
  if (!pdfjsImport) {
    // Resolved against sidebar.html, not this script: dynamic import() of a relative path from a
    // classic script is easy to get wrong, and the vendor folder sits next to sidebar.html.
    pdfjsImport = import(new URL(PDFJS_PATH, document.baseURI).href).then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(PDFJS_WORKER_PATH, document.baseURI).href;
      return pdfjs;
    });
    pdfjsImport.catch((err) => {
      logWarn("pdf.js could not be loaded; the next PDF will try again:", err);
      pdfjsImport = null;
    });
  }
  return pdfjsImport;
}

// Returns { text, pagesRead, totalPages }. A scanned PDF has no text layer and gives "".
async function readPdfText(file) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  // isEvalSupported: false because the extension's CSP forbids eval; reading text needs no
  // font programs anyway.
  const loadingTask = pdfjs.getDocument({ data, isEvalSupported: false });
  try {
    const pdf = await loadingTask.promise;
    const pagesRead = Math.min(pdf.numPages, MAX_PDF_PAGES);
    const pages = [];
    for (let number = 1; number <= pagesRead; number += 1) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      pages.push(pdfItemsToText(content.items));
    }
    return { text: pages.filter(Boolean).join("\n\n"), pagesRead, totalPages: pdf.numPages };
  } finally {
    // The loading task, not the document, owns the worker: destroying it frees the PDF's memory.
    loadingTask.destroy();
  }
}

// pdf.js returns a page as runs of text; hasEOL marks where a line ends in the PDF.
function pdfItemsToText(items) {
  return items
    .map((item) => (item.str || "") + (item.hasEOL ? "\n" : ""))
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
