/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The style linter for agent messages: long sentences
// (crates/hitmeup-proto/src/style.rs).
//
// - Code spans, code blocks, block quotes and HTML blocks are not prose and
//   are skipped; quoting bypasses the linter by design. The blocks come from
//   a CommonMark parser with source offsets, not from line heuristics.
// - Sentences and words follow the Unicode rules (UAX #29), here through
//   Intl.Segmenter; spans are UTF-8 byte offsets in the body, as in Rust.
// - Word counts mean something only where words are space-separated, so the
//   strict mode refuses only text that looksEnglish.
//
// It is a style linter, not a check of full STE compliance: it never
// rewrites anything.

import { fromMarkdown } from "mdast-util-from-markdown";

/** Default longest sentence, in words. */
export const DEFAULT_MAX_WORDS = 25;

/** A sentence over the threshold: its byte span in the body and its words. */
export interface LongSentence {
  start: number;
  end: number;
  words: number;
}

interface MdNode {
  type: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Block parents: an `html` node right under one is an HTML block, not inline HTML. */
const BLOCK_PARENTS = new Set(["root", "blockquote", "listItem"]);

const notProse = (n: MdNode, parent: string) =>
  n.type === "code" ||
  n.type === "inlineCode" ||
  n.type === "blockquote" ||
  (n.type === "html" && BLOCK_PARENTS.has(parent));

/** The body with code and quotes blanked out; UTF-16 offsets and newlines kept. */
function prose(body: string): string {
  const out = body.split("");
  const walk = (n: MdNode, parent: string) => {
    const from = n.position?.start.offset;
    const to = n.position?.end.offset;
    if (notProse(n, parent) && from !== undefined && to !== undefined) {
      for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
      return;
    }
    for (const c of n.children ?? []) walk(c, n.type);
  };
  walk(fromMarkdown(body) as MdNode, "");
  return out.join("");
}

const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });
const wordSegmenter = new Intl.Segmenter("en", { granularity: "word" });
const encoder = new TextEncoder();

const words = (s: string) =>
  [...wordSegmenter.segment(s)].filter((w) => w.isWordLike).map((w) => w.segment);

/** Sentences of `body` with more than `max` words. */
export function longSentences(body: string, max: number): LongSentence[] {
  const text = prose(body);
  const bytes = (i: number) => encoder.encode(body.slice(0, i)).length;
  const out: LongSentence[] = [];
  for (const { index, segment } of sentenceSegmenter.segment(text)) {
    const count = words(segment).length;
    if (count > max) {
      const lead = segment.length - segment.trimStart().length;
      const end = index + segment.trimEnd().length;
      out.push({ start: bytes(index + lead), end: bytes(end), words: count });
    }
  }
  return out;
}

const COMMON = new Set("the a an is are to of and in it for on with this that be".split(" "));

/**
 * Whether the prose of `body` reads as English: Latin letters only, and some
 * common English function words. Unknown text is not English.
 */
export function looksEnglish(body: string): boolean {
  const text = prose(body);
  const letters = text.match(/\p{Alphabetic}/gu) ?? [];
  if (letters.length === 0 || letters.some((c) => c > "\x7f")) return false;
  const all = words(text).map((w) => w.toLowerCase());
  return all.filter((w) => COMMON.has(w)).length * 10 >= all.length;
}
