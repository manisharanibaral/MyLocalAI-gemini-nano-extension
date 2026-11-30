// "Add page text": features/page-reader.js keeps what a reader would read and drops menus, ads,
// banners and scripts. Part of tests/full-page-checks.mjs: the extractor runs against a small
// fake DOM tree (only the node properties it uses), nothing is rendered.
import assert from "node:assert/strict";
import vm from "node:vm";
import { read } from "../helpers/sources.mjs";

// ===================== A TINY DOM =====================
function text(value) {
  return { nodeType: 3, nodeName: "#text", nodeValue: value, textContent: value, childNodes: [] };
}

function el(tag, attrs = {}, ...children) {
  const nodes = children.map((child) => (typeof child === "string" ? text(child) : child));
  return {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    childNodes: nodes,
    getAttribute: (name) => (name in attrs ? String(attrs[name]) : null),
    hasAttribute: (name) => name in attrs,
    get textContent() { return nodes.map((node) => node.textContent).join(""); },
  };
}

// hiddenIds: elements whose computed style is display:none, as a stylesheet would make them.
function page(body, { title = "Test page", hiddenIds = [] } = {}) {
  return {
    title,
    body,
    location: { href: "https://example.com/post" },
    defaultView: {
      getComputedStyle: (node) => ({
        display: hiddenIds.includes(node.getAttribute("id")) ? "none" : "block",
        visibility: "visible",
      }),
    },
  };
}

const context = vm.createContext({ window: {}, chrome: {} });
vm.runInContext(read("features/page-reader.js"), context, { filename: "features/page-reader.js" });
const { extractReadablePage, readTab } = context.window.MyLocalAIPageReader;
// chrome.scripting sends only the function's source to the tab, so the checks run a copy compiled
// from that source in an empty context: any helper it used from outside would be missing here.
const isolatedExtract = vm.runInNewContext(`(${extractReadablePage.toString()})`);
const extract = (doc, maxChars = 100000) => isolatedExtract(maxChars, doc);

const prose = "Readable sentences about the topic, long enough to look like an article paragraph. ".repeat(3).trim();

// ===================== THE ARTICLE WINS OVER THE PAGE AROUND IT =====================
{
  const body = el("body", {},
    el("header", {}, el("a", { href: "/" }, "Site logo"), el("nav", {}, el("a", {}, "Home"), el("a", {}, "About"))),
    el("div", { class: "cookie-banner" }, "We use cookies. Accept all?"),
    el("article", {},
      el("header", {}, el("h1", {}, "The real title"), el("p", {}, "By A. Writer")),
      el("p", {}, prose),
      el("h2", {}, "A section"),
      el("ul", {}, el("li", {}, "first point"), el("li", {}, el("p", {}, "second point")),
        el("li", {}, "parent", el("ul", {}, el("li", {}, "child one"), el("li", {}, "child two")))),
      el("pre", {}, "const x = 1;\n  indented();\n"),
      el("div", { class: "share-buttons" }, el("a", {}, "Tweet"), el("a", {}, "Share")),
      el("script", {}, "trackUser()"),
      el("p", { "aria-hidden": "true" }, "screen-reader trap"),
      el("p", { id: "collapsed" }, "hidden by css")),
    el("aside", {}, "Related posts you may like"),
    el("footer", {}, "© Site 2026"));
  const result = extract(page(body, { title: "  The real title | Site  ", hiddenIds: ["collapsed"] }));
  const out = result.text;

  assert.equal(result.title, "The real title | Site", "the tab title, squeezed");
  assert.equal(result.url, "https://example.com/post");
  assert.match(out, /^# The real title\n\nBy A\. Writer\n\nReadable sentences/, "the article header (title, byline) is kept");
  assert.match(out, /## A section\n\n- first point\n- second point\n/, "headings and lists become Markdown, one line per item");
  assert.match(out, /\n- parent\n  - child one\n  - child two\n/, "a nested list is indented under its item");
  assert.match(out, /```\nconst x = 1;\n {2}indented\(\);\n```/, "code keeps its line breaks and indentation");
  for (const noise of ["Site logo", "Home", "cookies", "Tweet", "trackUser", "screen-reader trap", "hidden by css", "Related posts", "© Site"]) {
    assert.doesNotMatch(out, new RegExp(noise), `"${noise}" is page furniture, not content`);
  }
  assert.doesNotMatch(out, /\n{3,}/, "at most one blank line between blocks");
  assert.equal(result.truncated, false);
}

// ===================== NO <article>: THE BODY, WITHOUT ITS MENUS =====================
{
  const body = el("body", { class: "has-modal" },
    el("header", {}, "Site header"),
    el("div", { role: "navigation" }, el("a", {}, "Menu link")),
    el("div", { class: "content" },
      el("p", {}, "Short page body."),
      el("ul", {}, el("li", {}, el("a", {}, "Link one")), el("li", {}, el("a", {}, "Link two"))),
      el("table", {}, el("tr", {}, el("th", {}, "Name"), el("th", {}, "Age")), el("tr", {}, el("td", {}, "Ann"), el("td", {}, "30"))),
      el("div", { class: "comments" }, el("p", {}, "A reader's comment is content on a forum."))));
  const out = extract(page(body)).text;
  assert.match(out, /Short page body\./, "a body class such as has-modal does not drop the page");
  assert.doesNotMatch(out, /Site header|Menu link/, "the site header and role=navigation are dropped");
  assert.doesNotMatch(out, /Link one/, "a short list of nothing but links is a menu");
  assert.match(out, /Name \| Age\nAnn \| 30/, "table rows stay one per line");
  assert.match(out, /A reader's comment/, "comment sections are kept");
}

// ===================== VERY LONG PAGES ARE CUT, AND SAY SO =====================
{
  const body = el("body", {}, el("main", {}, el("p", {}, prose), el("p", {}, prose), el("p", {}, prose)));
  const result = extract(page(body), 100);
  assert.equal(result.text.length <= 100, true);
  assert.equal(result.truncated, true);
  assert.ok(result.totalChars > 100, "the full length is reported for the editor's note");
}

// ===================== THE PANEL SIDE INJECTS THE FUNCTION, NOT A FILE =====================
{
  const calls = [];
  context.chrome.scripting = {
    executeScript: async (options) => {
      calls.push(options);
      return [{ result: { title: "T", url: "u", text: "x", totalChars: 1, truncated: false } }];
    },
  };
  const result = await readTab(7, 500);
  assert.equal(result.text, "x");
  assert.equal(calls[0].target.tabId, 7);
  assert.equal(calls[0].func, extractReadablePage, "the extractor is copied into the page, so it must be self-contained");
  assert.deepEqual([...calls[0].args], [500], "only JSON goes across; the page uses its own document");

  context.chrome.scripting.executeScript = async () => [{ result: null }];
  await assert.rejects(readTab(7, 500), /returned nothing/, "a page that returns nothing is an error, not empty text");
}

console.log("Page reader checks passed");
