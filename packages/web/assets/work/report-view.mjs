/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Draws the Markdown tree of markdown.mjs as DOM nodes (never innerHTML).
// Every piece of visible text is a leaf with source offsets (code points).
// hooks.leaf(text, start, end) may return the nodes that draw a leaf (the
// comment field wraps sentences there); hooks.after(start, end, last) returns
// nodes to put after a leaf block (paragraph, heading, code block).
import {el} from "./ui.mjs";
import {parseMarkdown} from "./markdown.mjs";

export function renderMarkdown(source, hooks = {}) {
  const doc = parseMarkdown(source);
  const last = lastLeafBlock(doc);
  const ctx = {hooks, last};
  return blocks(doc.children, ctx);
}

export function markdownView(source, cls = "md") {
  return el("div", cls, ...renderMarkdown(source));
}

function lastLeafBlock(node) {
  let found = null;
  const walk = n => {
    if (n.type === "heading" || n.type === "paragraph" || n.type === "code") { found = n; return; }
    for (const k of [n.children, n.items]) if (k) for (const c of k) walk(c);
  };
  walk(node);
  return found;
}

function leaf(text, start, end, ctx, plain = false) {
  const drawn = ctx.hooks.leaf?.(text, start, end, plain);
  return drawn === undefined ? [text] : drawn;
}

function after(block, ctx) {
  return ctx.hooks.after?.(block.start, block.end, block === ctx.last) || [];
}

function blocks(nodes, ctx) {
  const out = [];
  for (const n of nodes) {
    if (n.type === "heading") {
      out.push(el("h" + Math.min(6, n.level + 2), "md-h md-h" + n.level, ...inlines(n.children, ctx)), ...after(n, ctx));
    } else if (n.type === "paragraph") {
      out.push(el("p", "md-p", ...inlines(n.children, ctx)), ...after(n, ctx));
    } else if (n.type === "code") {
      const code = el("code", n.lang ? "md-lang-" + n.lang.replace(/[^\w-]/g, "") : "", ...leaf(n.text, n.start, n.end, ctx));
      out.push(el("pre", "md-code", code), ...after(n, ctx));
    } else if (n.type === "list") {
      out.push(el(n.ordered ? "ol" : "ul", "md-list", ...n.items.map(i => el("li", "md-item", ...blocks(i.children, ctx)))));
    }
  }
  return out;
}

function inlines(nodes, ctx, plain = true) {
  const out = [];
  for (const n of nodes) {
    const before = out.length;
    if (n.type === "text") out.push(...leaf(n.text, n.start, n.end, ctx, plain));
    else if (n.type === "code") out.push(el("code", "md-inline", ...leaf(n.text, n.start, n.end, ctx)));
    else if (n.type === "strong") out.push(el("strong", "", ...inlines(n.children, ctx, false)));
    else if (n.type === "em") out.push(el("em", "", ...inlines(n.children, ctx, false)));
    else if (n.type === "link") {
      const a = el("a", "md-link", ...inlines(n.children, ctx, false));
      a.href = n.href;
      a.setAttribute("rel", "noopener noreferrer");
      a.setAttribute("target", "_blank");
      out.push(a);
    }
    // hooks.inlineEnd(end): nodes to put after a top-level inline node.
    if (plain && out.length > before) out.push(...(ctx.hooks.inlineEnd?.(n.end) || []));
  }
  return out;
}
