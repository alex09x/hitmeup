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
// (crates/hitmeup-desktop-core tests/markdown.rs).

import { expect, test } from "bun:test";
import { type Block, blocks, plain, previewText, type Span, spans } from "../src/markdown.ts";

const s = (text: string, bold: boolean, code: boolean): Span => ({ text, bold, code });
const para = (...sp: Span[]): Block => ({ block: "para", spans: sp });

test("a real agent answer reads as meant", () => {
  const body =
    "Тест добавлен в ветке `builder/no-date-not-overdue`.\n\n" +
    "- **Где считается просрочка:** `src/deadline.rs`, функция `item()`\n" +
    "- **Тест:** без даты не просрочено\n\n" +
    "```\ncargo test deadline\n```\n" +
    "@reviewer please review";
  const b = blocks(body);
  expect(b.length).toBe(5);
  expect(b[0]).toEqual(
    para(
      s("Тест добавлен в ветке ", false, false),
      s("builder/no-date-not-overdue", false, true),
      s(".", false, false),
    ),
  );
  const item = b[1];
  if (item?.block !== "item") throw new Error(`an item: ${JSON.stringify(item)}`);
  expect(item.marker).toBe("•");
  expect(item.spans[0]).toEqual(s("Где считается просрочка:", true, false));
  expect(plain(item.spans)).toBe("Где считается просрочка: src/deadline.rs, функция item()");
  expect(b[3]).toEqual({ block: "code", text: "cargo test deadline" });
  expect(b[4]).toEqual(para(s("@reviewer please review", false, false)));
});

test("headings, numbers and line breaks", () => {
  const b = blocks("## Plan\n1. build\n2. test\nline one\nline two");
  expect(b[0]).toEqual({ block: "heading", spans: [s("Plan", false, false)] });
  expect(b[1]).toEqual({ block: "item", marker: "1.", spans: [s("build", false, false)] });
  expect(b[2]).toEqual({ block: "item", marker: "2.", spans: [s("test", false, false)] });
  expect(b[3]).toEqual(para(s("line one\nline two", false, false)));
  // Not a heading or an item without the space.
  expect(blocks("#hashtag")[0]?.block).toBe("para");
  expect(blocks("-5 degrees")[0]?.block).toBe("para");
});

test("nothing written is ever lost", () => {
  expect(plain(spans("a ` b"))).toBe("a ` b");
  expect(plain(spans("2 ** 3 = 8"))).toBe("2 ** 3 = 8");
  expect(plain(spans("``"))).toBe("``");
  expect(spans("**bold** and **more**").length).toBe(3);
  // Never closed: all of it as written.
  expect(blocks("```rust\nfn x()")).toEqual([para(s("```rust\nfn x()", false, false))]);
  expect(blocks("```")).toEqual([para(s("```", false, false))]);
  expect(blocks("")).toEqual([]);
});

test("fences, ticks and stars keep everything", () => {
  // ```lang inside a block is code, not its end.
  expect(blocks("```\na\n```example\nb\n```")).toEqual([
    { block: "code", text: "a\n```example\nb" },
  ]);
  // A run of backticks is text; a single pair is code.
  expect(plain(spans("use ``x`` or `y`"))).toBe("use ``x`` or y");
  // `**` inside code never closes bold.
  expect(plain(spans("**a `b**` c"))).toBe("**a b** c");
  // Four stars are text.
  expect(plain(spans("****"))).toBe("****");
  expect(spans("**x**")[0]).toEqual(s("x", true, false));
});

test("one rule for ticks in spans and in the bold lookahead", () => {
  // A single tick, then a double run later: both text.
  expect(plain(spans("a ` b ``c``"))).toBe("a ` b ``c``");
  // An odd run of literal ticks and unmatched bold: nothing stripped.
  const sp = spans("**x ``` `a**b`");
  expect(plain(sp)).toBe("**x ``` a**b");
  expect(sp.some((x) => x.code && x.text === "a**b")).toBe(true);
  // A code span with a double run inside closes at the single tick.
  expect(spans("`a``b`")[0]).toEqual(s("a``b", false, true));
});

test("a literal line of ticks is not a fence", () => {
  const b = blocks("```literal```\n# Next\n```\necho hi\n```");
  expect(b.length).toBe(3);
  const first = b[0];
  expect(first?.block === "para" && plain(first.spans)).toBe("```literal```");
  expect(b[1]).toEqual({ block: "heading", spans: [s("Next", false, false)] });
  expect(b[2]).toEqual({ block: "code", text: "echo hi" });
});

test("a preview reads without its marks", () => {
  expect(previewText("- **Опечатки:** в `README` их нет")).toBe("- Опечатки: в README их нет");
  // Unclosed or cut by the preview: text, nothing lost.
  expect(previewText("see **this and `that")).toBe("see **this and `that");
});
