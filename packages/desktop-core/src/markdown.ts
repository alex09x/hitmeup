/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The small Markdown agents write, as a message shows it
// (crates/hitmeup-desktop-core src/markdown.rs): paragraphs (their line
// breaks kept), `#` headings, `-`/`*`/`1.` list items, fenced code blocks, and
// in a line `` `code` `` and `**bold**`. Anything else is text as written;
// nothing is a link or an image, and no markup is ever lost (an unclosed mark
// is text).

/** A piece of a line: its text and how it looks. */
export type Span = { text: string; bold: boolean; code: boolean };

/** A block of a message. */
export type Block =
  /** Lines of text (joined by `\n`). */
  | { block: "para"; spans: Span[] }
  /** A heading (any level). */
  | { block: "heading"; spans: Span[] }
  /** A list item: its marker (`•` or `3.`) and text. */
  | { block: "item"; marker: string; spans: Span[] }
  /** A fenced code block, as written. */
  | { block: "code"; text: string };

/** The lines of `body` as Rust's `str::lines` gives them. */
function lines(body: string): string[] {
  const out = body.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (out.at(-1) === "") out.pop();
  return out;
}

/** Message text `body` as blocks. */
export function blocks(body: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) {
      out.push({ block: "para", spans: spans(para.join("\n")) });
      para = [];
    }
  };
  const all = lines(body);
  for (let i = 0; i < all.length; i++) {
    const line = all[i] as string;
    const t = line.trimStart();
    // A fence opens with ``` and an info word, no other backtick in it (```literal``` on one line is text).
    if (t.startsWith("```") && !t.slice(3).includes("`")) {
      flush();
      const code: string[] = [];
      let closed = false;
      for (i += 1; i < all.length; i++) {
        const l = all[i] as string;
        // Only a bare fence closes (```lang never does).
        if (l.trim() === "```") {
          closed = true;
          break;
        }
        code.push(l);
      }
      // Never closed: all of it as written, its fence line too.
      if (closed) out.push({ block: "code", text: code.join("\n") });
      else
        out.push({
          block: "para",
          spans: [{ text: [line, ...code].join("\n"), bold: false, code: false }],
        });
      continue;
    }
    if (t === "") {
      flush();
      continue;
    }
    const h = heading(t);
    if (h !== undefined) {
      flush();
      out.push({ block: "heading", spans: spans(h) });
      continue;
    }
    const it = item(t);
    if (it !== undefined) {
      flush();
      out.push({ block: "item", marker: it[0], spans: spans(it[1]) });
      continue;
    }
    para.push(line);
  }
  flush();
  return out;
}

/** `# Title` (1 to 6 `#`, then a space): its text. */
function heading(t: string): string | undefined {
  const n = /^#*/.exec(t)?.[0].length ?? 0;
  return n >= 1 && n <= 6 && t.slice(n).startsWith(" ") ? t.slice(n).trim() : undefined;
}

/** `- x`, `* x`, `12. x`: (marker as shown, text). */
function item(t: string): [string, string] | undefined {
  for (const b of ["- ", "* ", "+ "]) if (t.startsWith(b)) return ["•", t.slice(b.length)];
  const digits = /^[0-9]*/.exec(t)?.[0].length ?? 0;
  if (digits >= 1 && digits <= 3 && t.slice(digits).startsWith(". "))
    return [`${t.slice(0, digits)}.`, t.slice(digits + 2)];
  return undefined;
}

/** How many backticks `s` starts with. */
const run = (s: string) => /^`*/.exec(s)?.[0].length ?? 0;

/** One character of `s` from its start (a whole code point). */
const charLen = (s: string) => ((s.codePointAt(0) ?? 0) > 0xffff ? 2 : 1);

/**
 * A code span at the start of `s`: one backtick, some text, then a run of
 * exactly one backtick (longer runs inside are text): its text and how many
 * characters it takes. The one rule both the spans and the bold lookahead use.
 */
function codeSpan(s: string): [string, number] | undefined {
  if (run(s) !== 1) return undefined;
  const body = s.slice(1);
  let i = 0;
  while (i < body.length) {
    const n = run(body.slice(i));
    if (n === 0) i += charLen(body.slice(i));
    else if (n === 1 && i > 0) return [body.slice(0, i), i + 2];
    else i += n;
  }
  return undefined;
}

/** Whether `r` has a `**` that is not inside a code span. */
function closes(r: string): boolean {
  let rest = r;
  while (rest !== "") {
    if (rest.startsWith("**")) return true;
    const ticks = run(rest);
    let skip: number;
    if (ticks === 0) skip = charLen(rest);
    else skip = codeSpan(rest)?.[1] ?? ticks;
    rest = rest.slice(skip);
  }
  return false;
}

/** A line's spans: `` `code` `` and `**bold**`, closed ones only. */
export function spans(text: string): Span[] {
  const out: Span[] = [];
  let plain = "";
  let bold = false;
  let rest = text;
  const push = (s: string, b: boolean, code: boolean) => {
    if (s === "") return;
    const l = out.at(-1);
    if (l !== undefined && l.bold === b && l.code === code) l.text += s;
    else out.push({ text: s, bold: b, code });
  };
  while (rest !== "") {
    // A run of two or more backticks is text, whole.
    const ticks = run(rest);
    if (ticks > 1) {
      plain += rest.slice(0, ticks);
      rest = rest.slice(ticks);
      continue;
    }
    const cs = codeSpan(rest);
    if (cs !== undefined) {
      push(plain, bold, false);
      plain = "";
      push(cs[0], bold, true);
      rest = rest.slice(cs[1]);
      continue;
    }
    // Bold opens only with text before a closing `**` outside code, and closes only after some.
    if (rest.startsWith("**")) {
      const r = rest.slice(2);
      if (bold || (!r.startsWith("**") && closes(r))) {
        push(plain, bold, false);
        plain = "";
        bold = !bold;
        rest = r;
        continue;
      }
    }
    const n = charLen(rest);
    plain += rest.slice(0, n);
    rest = rest.slice(n);
  }
  push(plain, bold, false);
  return out;
}

/** The text of `spans`, as shown (the marks gone). */
export const plain = (ss: readonly Span[]) => ss.map((s) => s.text).join("");

/** A one-line preview as read: its closed code and bold marks gone, by the same rules as a message. */
export const previewText = (line: string) => plain(spans(line));
