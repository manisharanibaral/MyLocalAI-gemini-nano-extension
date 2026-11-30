/**
 * MyLocalAI — "Add page text": the readable text of the tab the panel is docked beside.
 *
 * A raw page is mostly noise for a small on-device model: menus, cookie banners, ads, share
 * buttons and scripts. This keeps the part a reader would read (the article or main content)
 * and turns it into light Markdown (headings, lists, code blocks) so the structure survives.
 *
 * sidebar/attachments/page-text.js calls window.MyLocalAIPageReader.readTab(); the user then
 * previews and edits the text before it becomes context. Needs the optional site access.
 */
(() => {
  "use strict";

  // ===================== FUNCTION RUN INSIDE THE PAGE =====================
  // chrome.scripting copies this function's source into the tab, so it must not use anything
  // from this file: every helper lives inside it. doc is only passed by the tests (args must be
  // JSON, so the page always gets undefined and uses its own document).
  function extractReadablePage(maxChars, doc) {
    doc = doc || document;
    const view = doc.defaultView || null;

    // Never content: code, media, controls and page furniture.
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME",
      "OBJECT", "EMBED", "VIDEO", "AUDIO", "IMG", "PICTURE", "NAV", "ASIDE", "FORM", "BUTTON",
      "INPUT", "SELECT", "TEXTAREA", "DIALOG", "LINK", "META"]);
    const SKIP_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "dialog",
      "alertdialog", "search", "menu", "menubar", "toolbar"]);
    // Class or id words that mark boilerplate. Matched as whole words so "header-image" in an
    // article is not mistaken for the site header, but "cookie-banner" is caught. Comment
    // sections are kept on purpose: on forums and Q&A sites they are the content.
    const BOILERPLATE = /(^|[\s_-])(cookie|consent|gdpr|advert|ads?|sponsor(ed)?|promo|newsletter|subscribe|share|sharing|social|related|recommended|popup|modal|breadcrumbs?|skip-link|sr-only|visually-hidden)($|[\s_-])/i;
    const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "BLOCKQUOTE", "FIGURE",
      "FIGCAPTION", "UL", "OL", "DL", "DT", "DD", "TABLE", "HR", "ADDRESS", "DETAILS", "SUMMARY"]);

    const isElement = (node) => node && node.nodeType === 1;
    const tagOf = (el) => String(el.nodeName || "").toUpperCase();
    const attr = (el, name) => (el.getAttribute ? el.getAttribute(name) || "" : "");
    const squeeze = (text) => String(text || "").replace(/\s+/g, " ");

    function isHidden(el) {
      if (el.hasAttribute?.("hidden") || attr(el, "aria-hidden") === "true") return true;
      if (!view?.getComputedStyle) return false;
      const style = view.getComputedStyle(el);
      return style.display === "none" || style.visibility === "hidden";
    }

    // keepHeader: inside an <article> the <header> holds the title and byline, which matter;
    // around the whole page it is the site's logo and menu.
    function isNoise(el, keepHeader) {
      const tag = tagOf(el);
      if (SKIP_TAGS.has(tag)) return true;
      if ((tag === "HEADER" || tag === "FOOTER") && !keepHeader) return true;
      if (SKIP_ROLES.has(attr(el, "role"))) return true;
      if (BOILERPLATE.test(`${attr(el, "class")} ${attr(el, "id")}`)) return true;
      return isHidden(el);
    }

    function textLength(node) {
      return squeeze(node.textContent).trim().length;
    }

    function linkTextLength(el) {
      let total = 0;
      for (const child of el.childNodes || []) {
        if (!isElement(child)) continue;
        total += tagOf(child) === "A" ? textLength(child) : linkTextLength(child);
      }
      return total;
    }

    // A short block that is mostly links is a menu or a tag cloud, not prose.
    function isLinkList(el) {
      const tag = tagOf(el);
      if (tag !== "UL" && tag !== "OL" && tag !== "DIV" && tag !== "SECTION") return false;
      const total = textLength(el);
      return total > 0 && total < 600 && linkTextLength(el) / total > 0.6;
    }

    // The <article>, <main> or role="main" holding the most text; else the whole body.
    function findContentRoot() {
      let best = null;
      let bestLength = 0;
      const visit = (el) => {
        const tag = tagOf(el);
        if (tag === "ARTICLE" || tag === "MAIN" || attr(el, "role") === "main") {
          const length = textLength(el);
          if (length > bestLength) { best = el; bestLength = length; }
        }
        for (const child of el.childNodes || []) if (isElement(child)) visit(child);
      };
      if (doc.body) visit(doc.body);
      return bestLength >= 200 ? best : doc.body;
    }

    // Writes the tree as light Markdown. Blocks are separated by "\n\n"; tidy() squeezes later.
    function render(node, out, keepHeader, inPre) {
      if (node.nodeType === 3) {
        out.push(inPre ? node.nodeValue : squeeze(node.nodeValue));
        return;
      }
      if (!isElement(node) || isNoise(node, keepHeader) || isLinkList(node)) return;
      const tag = tagOf(node);
      const children = () => (node.childNodes || []).forEach((c) => render(c, out, keepHeader, inPre || tag === "PRE"));
      if (/^H[1-6]$/.test(tag)) {
        out.push(`\n\n${"#".repeat(Number(tag[1]))} ${squeeze(node.textContent).trim()}\n\n`);
      } else if (tag === "PRE") {
        out.push(`\n\n\`\`\`\n${String(node.textContent || "").replace(/\n+$/, "")}\n\`\`\`\n\n`);
      } else if (tag === "LI") {
        out.push(renderListItem(node, keepHeader));
      } else if (tag === "BR") {
        out.push("\n");
      } else if (tag === "TR") {
        out.push("\n");
        children();
      } else if (tag === "TD" || tag === "TH") {
        children();
        out.push(" | ");
      } else if (BLOCK_TAGS.has(tag) || tag === "HEADER" || tag === "FOOTER") {
        out.push("\n\n");
        children();
        out.push("\n\n");
      } else {
        children();
      }
    }

    // One "- " line per item, even when the item wraps its text in <p>; a nested list's items
    // follow on their own lines, indented. Items sit on consecutive lines: the list around
    // them adds the blank lines.
    function renderListItem(li, keepHeader) {
      const inner = [];
      for (const child of li.childNodes || []) render(child, inner, keepHeader, false);
      const lines = inner.join("").split("\n").map((line) => line.replace(/\s+$/, "")).filter((line) => line.trim());
      if (!lines.length) return "";
      const [first, ...rest] = lines;
      return `\n- ${first.trim()}${rest.map((line) => `\n  ${line.replace(/^ (?! )/, "")}`).join("")}`;
    }

    // Trims every line, drops a line repeated right after itself, and keeps at most one blank
    // line between blocks. Code blocks are left as written.
    // Squeezes spaces and drops a table row's last " |", but keeps a nested list item's indent.
    function tidyLine(line) {
      const indent = (/^((?: {2})+)- /.exec(line) || ["", ""])[1];
      return indent + line.replace(/[ \t]+/g, " ").trim().replace(/\s*\|$/, "");
    }

    function tidy(raw) {
      const lines = [];
      let inCode = false;
      for (const line of raw.split("\n")) {
        if (line.trim() === "```") inCode = !inCode;
        const clean = inCode || line.trim() === "```" ? line.replace(/\s+$/, "") : tidyLine(line);
        if (!inCode && clean === "" && (lines.length === 0 || lines[lines.length - 1] === "")) continue;
        if (!inCode && clean !== "" && clean === lines[lines.length - 1]) continue;
        lines.push(clean);
      }
      return lines.join("\n").trim();
    }

    const root = findContentRoot();
    const out = [];
    // The root's own class is not checked: a body class like "has-modal" must not drop the page.
    const keepHeader = Boolean(root) && tagOf(root) !== "BODY";
    for (const child of root?.childNodes || []) render(child, out, keepHeader, false);
    let text = tidy(out.join(""));
    const title = squeeze(doc.title).trim();
    const total = text.length;
    const truncated = total > maxChars;
    if (truncated) text = text.slice(0, maxChars).trimEnd();
    return { title, url: String(doc.location?.href || doc.URL || ""), text, totalChars: total, truncated };
  }

  // ===================== PANEL SIDE =====================
  async function readTab(tabId, maxChars) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractReadablePage,
      args: [maxChars],
    });
    if (!result || !result.result) throw new Error("The page returned nothing.");
    return result.result;
  }

  window.MyLocalAIPageReader = { readTab, extractReadablePage };
})();
