/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Markdown subset parser for reports. Every text piece carries start/end
// offsets in code points (Array.from) of the source, so that
// Array.from(source).slice(start, end).join("") === piece.text.
// Nodes: blocks heading{level,children} paragraph{children} list{ordered,items}
// item{children: blocks} code{lang,text}; inline text, code, strong{children},
// em{children}, link{href,children}. No HTML is ever produced or parsed.

const SAFE = /^(https?:|mailto:)/i;
const LIST = /^( *)([-*+]|\d{1,9}[.)]) +(\S.*)?$/;
const FENCE = /^ *(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^ {0,3}(#{1,6})(?: +|$)(.*?)(?: +#+)?\s*$/d;

export function parseMarkdown(source) {
  const cps = Array.from(String(source));
  const lines = [];
  for (let at = 0; at <= cps.length;) {
    let end = at;
    while (end < cps.length && cps[end] !== "\n") end++;
    lines.push({ start: at, end, text: cps.slice(at, end).join("").replace(/\r$/, "") });
    at = end + 1;
  }
  const blocks = parseBlocks(cps, lines, 0, lines.length);
  return { type: "document", start: 0, end: cps.length, children: blocks };
}

const blank = (l) => l.text.trim() === "";
const indentOf = (s) => s.length - s.trimStart().length;

function parseBlocks(cps, lines, from, to) {
  const out = [];
  let i = from;
  while (i < to) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }
    const fence = FENCE.exec(line.text);
    if (fence) { const r = fenced(cps, lines, i, to, fence); out.push(r.node); i = r.next; continue; }
    const head = HEADING.exec(line.text);
    if (head) {
      const [a, b] = head.indices[2];
      const s = line.start + Array.from(line.text.slice(0, a)).length;
      const e = line.start + Array.from(line.text.slice(0, b)).length;
      out.push({ type: "heading", level: head[1].length, start: line.start, end: line.end, children: inline(cps, s, e) });
      i++; continue;
    }
    if (LIST.test(line.text)) { const r = parseList(cps, lines, i, to); out.push(r.node); i = r.next; continue; }
    let j = i + 1;
    while (j < to && !blank(lines[j]) && !FENCE.test(lines[j].text) && !HEADING.test(lines[j].text) && !LIST.test(lines[j].text)) j++;
    const s = line.start + indentOf(line.text);
    out.push({ type: "paragraph", start: s, end: lines[j - 1].start + Array.from(lines[j - 1].text.trimEnd()).length, children: [] });
    const p = out[out.length - 1];
    p.children = inline(cps, p.start, p.end);
    i = j;
  }
  return out;
}

function fenced(cps, lines, i, to, m) {
  const mark = m[1];
  let j = i + 1;
  while (j < to) {
    const t = lines[j].text.trim();
    if (t.length >= mark.length && t[0] === mark[0] && [...t].every((c) => c === mark[0])) break;
    j++;
  }
  const first = i + 1, last = j - 1;
  const start = first <= last ? lines[first].start : lines[i].end;
  const end = first <= last ? Math.max(lines[last].start, lines[last].end - (lines[last].end > lines[last].start && cps[lines[last].end - 1] === "\r" ? 1 : 0)) : start;
  const text = cps.slice(start, end).join("");
  return { node: { type: "code", lang: m[2] || "", text, start, end }, next: j < to ? j + 1 : j };
}

function parseList(cps, lines, i, to) {
  const base = indentOf(lines[i].text);
  const ordered = /^\s*\d/.test(lines[i].text);
  const items = [];
  let j = i;
  while (j < to) {
    const m = LIST.exec(lines[j].text);
    if (!m || m[1].length !== base && !(m[1].length < base + 2 && m[1].length >= base) ) break;
    if (/\d/.test(m[2][0]) !== ordered) break;
    const line = lines[j];
    const cStart = line.start + m[1].length + m[2].length + (line.text.slice(m[1].length + m[2].length).length - line.text.slice(m[1].length + m[2].length).trimStart().length);
    let k = j + 1;
    while (k < to && !blank(lines[k])) {
      const lm = LIST.exec(lines[k].text);
      if (lm) break;
      if (indentOf(lines[k].text) <= base || FENCE.test(lines[k].text)) break;
      k++;
    }
    const textEnd = lines[k - 1].start + Array.from(lines[k - 1].text.trimEnd()).length;
    const children = [];
    if (m[3] !== undefined) children.push({ type: "paragraph", start: cStart, end: textEnd, children: inline(cps, cStart, textEnd) });
    // nested blocks: following lines indented deeper than this item
    let n = k, open = null;
    while (n < to) {
      const t = lines[n].text;
      if (open) {
        const tt = t.trim();
        if (tt.length >= open.length && [...tt].every((c) => c === open[0])) open = null;
        n++; continue;
      }
      if (blank(lines[n])) {
        let q = n; while (q < to && blank(lines[q])) q++;
        if (q < to && indentOf(lines[q].text) > base) { n = q; continue; }
        break;
      }
      const ind = indentOf(t);
      if (ind <= base || (ind === base + 1 && LIST.test(t))) break;
      const fm = FENCE.exec(t);
      if (fm) open = fm[1];
      n++;
    }
    if (n > k) children.push(...parseBlocks(cps, lines, k, n));
    items.push({ type: "item", start: line.start, end: lines[Math.max(n, k) - 1].end, children });
    j = n;
    while (j < to && blank(lines[j])) j++;
    if (j < to && !(LIST.test(lines[j].text) && indentOf(lines[j].text) === base)) break;
  }
  return { node: { type: "list", ordered, start: items[0].start, end: items[items.length - 1].end, items }, next: j };
}

// End index of a raw HTML tag or comment starting at p, or -1.
function tagEnd(cps, p, to) {
  if (cps[p] !== "<") return -1;
  let e = -1;
  for (let q = p + 1; q < to; q++) if (cps[q] === ">") { e = q; break; }
  if (e < 0) return -1;
  const s = cps.slice(p, e + 1).join("");
  return /^<(\/?[A-Za-z][^<>]*|!--[\s\S]*)>$/.test(s) ? e : -1;
}

// End index of a raw HTML tag, or of the whole element when its closing tag follows.
function rawEnd(cps, p, to) {
  const te = tagEnd(cps, p, to);
  if (te < 0) return -1;
  const m = /^<([A-Za-z][A-Za-z0-9-]*)(?:[\s/][^>]*)?>$/.exec(cps.slice(p, te + 1).join(""));
  if (!m || cps[te - 1] === "/") return te;
  const name = m[1].toLowerCase();
  if (/^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/.test(name)) return te;
  const rest = cps.slice(te + 1, to).join("");
  const c = new RegExp(`</${name}\\s*>`, "i").exec(rest);
  if (!c) return te;
  return te + Array.from(rest.slice(0, c.index + c[0].length)).length;
}

function closeOf(cps, from, to, run, ch, skipCode) {
  for (let p = from; p <= to - run.length; p++) {
    if (cps[p] === "\\") { p++; continue; }
    const te = rawEnd(cps, p, to);
    if (te >= 0) { p = te; continue; }
    if (skipCode && cps[p] === "`") { let q = p; while (cps[q] === "`") q++; const f = findTicks(cps, q, to, q - p); if (f >= 0) { p = f; continue; } }
    if (cps[p] !== ch) continue;
    let q = p; while (q < to && cps[q] === ch) q++;
    if (q - p === run.length && p > from) return p;
    p = q - 1;
  }
  return -1;
}

function findTicks(cps, from, to, n) {
  for (let p = from; p < to; p++) {
    if (cps[p] !== "`") continue;
    let q = p; while (q < to && cps[q] === "`") q++;
    if (q - p === n) return q - 1;
    p = q - 1;
  }
  return -1;
}

const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

export function inline(cps, from, to) {
  const out = [];
  let ts = from;
  const flush = (e) => { if (e > ts) out.push({ type: "text", text: cps.slice(ts, e).join(""), start: ts, end: e }); };
  let p = from;
  while (p < to) {
    const c = cps[p];
    if (c === "\\" && p + 1 < to && /[\\`*_\[\]()#]/.test(cps[p + 1])) { p += 2; continue; }
    const te = rawEnd(cps, p, to);
    if (te >= 0) { p = te + 1; continue; } // raw HTML stays literal text
    if (c === "`") {
      let q = p; while (q < to && cps[q] === "`") q++;
      const close = findTicks(cps, q, to, q - p);
      if (close >= 0) {
        flush(p);
        const s = q, e = close - (q - p) + 1;
        out.push({ type: "code", text: cps.slice(s, e).join(""), start: s, end: e });
        p = ts = close + 1; continue;
      }
      p = q; continue;
    }
    if (c === "*" || c === "_") {
      let q = p; while (q < to && cps[q] === c) q++;
      const run = q - p;
      const open = cps[q] !== undefined && q < to && !/\s/.test(cps[q]) && !(c === "_" && isWord(cps[p - 1]));
      if (open && (run === 1 || run === 2)) {
        const mark = c.repeat(run);
        const close = closeOf(cps, q, to, mark, c, true);
        if (close > q && !/\s/.test(cps[close - 1]) && !(c === "_" && isWord(cps[close + run]))) {
          flush(p);
          out.push({ type: run === 2 ? "strong" : "em", children: inline(cps, q, close), start: q, end: close });
          p = ts = close + run; continue;
        }
      }
      p = q; continue;
    }
    if (c === "[" && p > from && cps[p - 1] === "!") { p++; continue; } // images stay text
    if (c === "[") {
      let depth = 0, rb = -1;
      for (let q = p; q < to; q++) {
        if (cps[q] === "\\") { q++; continue; }
        if (cps[q] === "[") depth++;
        else if (cps[q] === "]" && --depth === 0) { rb = q; break; }
      }
      if (rb > p + 1 && cps[rb + 1] === "(") {
        let rp = -1, depthP = 1;
        for (let q = rb + 2; q < to; q++) {
          if (cps[q] === "\\") { q++; continue; }
          if (cps[q] === "(") depthP++;
          else if (cps[q] === ")" && --depthP === 0) { rp = q; break; }
        }
        if (rp > 0) {
          const href = cps.slice(rb + 2, rp).join("").trim();
          if (href && !/\s/.test(href) && SAFE.test(href)) {
            flush(p);
            out.push({ type: "link", href, children: inline(cps, p + 1, rb), start: p + 1, end: rb });
            p = ts = rp + 1; continue;
          }
          p = rp + 1; continue; // unsafe target: the whole thing stays text
        }
      }
    }
    p++;
  }
  flush(to);
  return out;
}
