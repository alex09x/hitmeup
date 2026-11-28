/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The composer's text and selection without a window (crates/hitmeup-desktop
// src/edit.rs): what the input method (IME) asks for and changes. Offsets are
// JavaScript string offsets, UTF-16 units, as the platform's input method
// gives them; a composition in progress is the marked range; moves and
// deletions step over whole graphemes.

/** A half-open range of UTF-16 offsets. */
export type Range = { start: number; end: number };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const range = (start: number, end: number): Range => ({ start, end });

/** The text being written and its selection. */
export class Edit {
  content = "";
  selected: Range = range(0, 0);
  reversed = false;
  /** A composition the input method has not committed yet. */
  marked: Range | undefined;

  constructor(content = "") {
    this.content = content;
  }

  /** Where the cursor is. */
  cursor(): number {
    return this.reversed ? this.selected.start : this.selected.end;
  }

  /** The text of `r`. */
  slice(r: Range): string {
    return this.content.slice(r.start, r.end);
  }

  /** The grapheme boundary before `offset`. */
  previousBoundary(offset: number): number {
    let found = 0;
    for (const g of graphemes.segment(this.content)) {
      if (g.index >= offset) break;
      found = g.index;
    }
    return found;
  }

  /** The grapheme boundary after `offset`. */
  nextBoundary(offset: number): number {
    for (const g of graphemes.segment(this.content)) if (g.index > offset) return g.index;
    return this.content.length;
  }

  moveTo(offset: number): void {
    this.selected = range(offset, offset);
    this.reversed = false;
  }

  selectTo(offset: number): void {
    if (this.reversed) this.selected.start = offset;
    else this.selected.end = offset;
    if (this.selected.end < this.selected.start) {
      this.reversed = !this.reversed;
      this.selected = range(this.selected.end, this.selected.start);
    }
  }

  /** The range an input-method edit replaces: the one it names, else the composition, else the selection. */
  private target(r: Range | undefined): Range {
    return { ...(r ?? this.marked ?? this.selected) };
  }

  private splice(r: Range, text: string): void {
    this.content = this.content.slice(0, r.start) + text + this.content.slice(r.end);
  }

  /** Commit `text` over `r` (or the composition, or the selection): the composition ends. */
  replace(r: Range | undefined, text: string): void {
    const t = this.target(r);
    this.splice(t, text);
    const end = t.start + text.length;
    this.selected = range(end, end);
    this.reversed = false;
    this.marked = undefined;
  }

  /** The input method's composition `text` over `r` (or the current one, or the selection), with its own selection inside it. */
  replaceAndMark(r: Range | undefined, text: string, selectedInside?: Range): void {
    const t = this.target(r);
    this.splice(t, text);
    this.marked = text === "" ? undefined : range(t.start, t.start + text.length);
    const inside = selectedInside ?? range(text.length, text.length);
    this.selected = range(t.start + inside.start, t.start + inside.end);
    this.reversed = false;
  }

  /** A local edit (a key, the clipboard) ends a composition first, as it stands: the edit then acts on the selection only. */
  commitMarked(): void {
    this.marked = undefined;
  }

  /** Backspace: the selection, or the grapheme before the cursor. */
  backspace(): void {
    this.commitMarked();
    if (this.selected.start === this.selected.end)
      this.selectTo(this.previousBoundary(this.cursor()));
    this.replace(undefined, "");
  }

  /** Delete: the selection, or the grapheme after the cursor. */
  delete(): void {
    this.commitMarked();
    if (this.selected.start === this.selected.end) this.selectTo(this.nextBoundary(this.cursor()));
    this.replace(undefined, "");
  }

  /** Cut: the selection's text (copied by the caller), taken out. */
  cut(): string {
    this.commitMarked();
    const text = this.slice(this.selected);
    this.replace(undefined, "");
    return text;
  }

  /** Take the text out (it was sent): the composer is empty again. */
  take(): string {
    const text = this.content;
    this.content = "";
    this.selected = range(0, 0);
    this.reversed = false;
    this.marked = undefined;
    return text;
  }

  /** Whether this is the empty composer. */
  empty(): boolean {
    return this.content === "" && this.cursor() === 0 && this.marked === undefined;
  }
}
