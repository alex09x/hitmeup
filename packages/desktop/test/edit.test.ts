/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The composer's editing without a window (crates/hitmeup-desktop
// tests/edit.rs and tests/input.rs): an input method's composition committed
// or replaced, offsets over text outside the BMP, deletion by whole
// graphemes, a deletion inside a composition taking the selection only; the
// composer element's Enter, lock and revision; the sideways viewport.

import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { Composer } from "../src/composer.ts";
import { Edit } from "../src/edit.ts";
import { colour, themeCss } from "../src/theme.ts";
import { scrollToCaret } from "../src/viewport.ts";

const r = (start: number, end: number) => ({ start, end });

describe("edit", () => {
  test("an input method composes then commits", () => {
    const e = new Edit();
    e.replace(undefined, "Привет ");
    // Japanese: "にほん" composed in steps, its own cursor at the end.
    e.replaceAndMark(undefined, "に");
    expect(e.marked && e.slice(e.marked)).toBe("に");
    e.replaceAndMark(undefined, "にほ", r(2, 2));
    e.replaceAndMark(undefined, "にほん", r(3, 3));
    expect(e.content).toBe("Привет にほん");
    expect(e.cursor()).toBe(e.content.length);
    // The candidate is chosen: the composition becomes the final text.
    e.replace(undefined, "日本");
    expect([e.content, e.marked]).toEqual(["Привет 日本", undefined]);
    expect(e.cursor()).toBe(e.content.length);
    // A composition that is cancelled leaves nothing.
    e.replaceAndMark(undefined, "x");
    e.replaceAndMark(undefined, "");
    expect([e.content, e.marked]).toEqual(["Привет 日本", undefined]);
  });

  test("offsets cover text outside the BMP", () => {
    const e = new Edit("a😀b");
    // The input method replaces the emoji by its UTF-16 range (two units).
    e.replace(r(1, 3), "🙂");
    expect(e.content).toBe("a🙂b");
    expect(e.cursor()).toBe(3);
    expect(e.previousBoundary(3)).toBe(1);
    expect(e.nextBoundary(1)).toBe(3);
  });

  test("deletion and moves take whole graphemes", () => {
    const e = new Edit();
    // A family emoji is one grapheme of several code points.
    e.replace(undefined, "ok 👨‍👩‍👧 é");
    e.backspace();
    expect(e.content).toBe("ok 👨‍👩‍👧 ");
    e.backspace();
    e.backspace();
    expect(e.content).toBe("ok ");
    e.moveTo(0);
    e.delete();
    expect(e.content).toBe("k ");
    // A selection made backwards is deleted as one.
    e.moveTo(e.content.length);
    e.replace(undefined, "hello");
    expect(e.content).toBe("k hello");
    e.moveTo(e.content.length);
    e.selectTo(1);
    expect(e.reversed).toBe(true);
    e.backspace();
    expect(e.content).toBe("k");
    expect(e.take()).toBe("k");
    expect(e.empty()).toBe(true);
  });

  test("a deletion inside a composition takes the selection only", () => {
    // にほん composed, its cursor after ほ.
    let e = new Edit();
    e.replaceAndMark(undefined, "にほん", r(2, 2));
    e.backspace();
    expect([e.content, e.marked]).toEqual(["にん", undefined]);
    expect(e.cursor()).toBe("に".length);
    e = new Edit();
    e.replaceAndMark(undefined, "にほん", r(0, 0));
    e.delete();
    expect([e.content, e.marked]).toEqual(["ほん", undefined]);
    // Cut a selection inside a composition: only it goes, and is given back.
    e = new Edit();
    e.replaceAndMark(undefined, "にほん", r(1, 2));
    expect(e.cut()).toBe("ほ");
    expect([e.content, e.marked]).toEqual(["にん", undefined]);
  });
});

describe("composer", () => {
  const make = () => {
    const doc = new Window().document as unknown as Document;
    const c = new Composer(doc, "Message");
    doc.body.append(c.el);
    const sent: string[] = [];
    c.onSubmit = (t) => sent.push(t);
    const key = (init: KeyboardEventInit) =>
      c.el.dispatchEvent(
        new (doc.defaultView as unknown as typeof globalThis).KeyboardEvent("keydown", init),
      );
    const type = (text: string) => {
      c.el.value = text;
      c.el.dispatchEvent(new (doc.defaultView as unknown as typeof globalThis).Event("input"));
    };
    return { c, doc, sent, key, type };
  };

  test("Enter sends non-blank text, which stays; a composition is committed, not sent", () => {
    const { c, doc, sent, key, type } = make();
    key({ key: "Enter" });
    type("   ");
    key({ key: "Enter" });
    expect(sent).toEqual([]);
    type("hi");
    key({ key: "Enter" });
    expect(sent).toEqual(["hi"]);
    expect(c.text()).toBe("hi");
    const W = doc.defaultView as unknown as typeof globalThis;
    c.el.dispatchEvent(new W.CompositionEvent("compositionstart"));
    key({ key: "Enter" });
    key({ key: "Enter", isComposing: true });
    expect(sent).toEqual(["hi"]);
    c.el.dispatchEvent(new W.CompositionEvent("compositionend"));
    key({ key: "Enter" });
    expect(sent).toEqual(["hi", "hi"]);
  });

  test("locked: nothing is sent; the revision moves on with every change of the text only", () => {
    const { c, sent, key, type } = make();
    const r0 = c.revision();
    type("a");
    type("a");
    expect(c.revision()).toBe(r0 + 1);
    c.setText("draft");
    expect(c.revision()).toBe(r0 + 2);
    expect(c.el.selectionStart).toBe(5);
    c.setLocked(true);
    expect(c.locked()).toBe(true);
    key({ key: "Enter" });
    c.submitNow();
    expect(sent).toEqual([]);
    c.setLocked(false);
    c.submitNow();
    expect(sent).toEqual(["draft"]);
  });
});

test("the viewport moves as little as possible", () => {
  // Fits: never scrolls.
  expect(scrollToCaret(0, 50, 200, 60)).toBe(0);
  // Past the right edge: just enough.
  expect(scrollToCaret(0, 300, 200, 400)).toBe(102);
  // Left of the view: to the caret.
  expect(scrollToCaret(150, 40, 200, 400)).toBe(40);
  // Inside the view: unchanged.
  expect(scrollToCaret(100, 150, 200, 400)).toBe(100);
  // The line got shorter: never past its end.
  expect(scrollToCaret(300, 100, 200, 250)).toBe(52);
  // 100 characters of 8.4 px in a 200 px field: the caret at its right edge.
  expect(scrollToCaret(0, 840, 200, 840)).toBeCloseTo(642, 2);
});

test("the theme sets every role, dark or light", () => {
  expect(colour("tint", false)).toBe("#3FB8AF");
  expect(colour("tint", true)).toBe("#1F7F78");
  const css = themeCss(true, "darwin");
  expect(css).toContain("--hmu-pink:#C2255C;");
  expect(css).toContain("--hmu-mono:Menlo,monospace;");
  expect(css).toContain("color-scheme:light");
});
