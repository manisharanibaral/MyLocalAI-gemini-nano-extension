// Copies the two pdf.js files the panel needs into vendor/pdfjs/. Only text is read from a
// PDF, so the renderer, sandbox, fonts and viewer stay out of the extension.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, "node_modules", "pdfjs-dist", "build");
const to = join(here, "..", "..", "vendor", "pdfjs");

mkdirSync(to, { recursive: true });
// Saved as .js: an extension serves .js with a JavaScript MIME type for sure, which import() and
// the module worker require. The content is still an ES module.
for (const name of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
  const target = name.replace(/\.mjs$/, ".js");
  copyFileSync(join(from, name), join(to, target));
  console.log(`vendor/pdfjs/${target}`);
}
