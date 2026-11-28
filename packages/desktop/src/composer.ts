/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The composer's one-line input (crates/hitmeup-desktop src/input.rs). The
// webview's own input element does the input method, the caret, the
// clipboard and the sideways scroll; this keeps what the desk needs of it:
// read-only while its text is kept, a revision that moves on with every
// change of the text, and Enter that commits an unfinished composition rather
// than sending it.

export class Composer {
  readonly el: HTMLInputElement;
  private rev = 0;
  private composing = false;
  private last: string;
  /** The person asked to send this text (it is still in the input). */
  onSubmit: (text: string) => void = () => {};

  constructor(doc: Document, placeholder: string) {
    this.el = doc.createElement("input");
    this.el.type = "text";
    this.el.className = "composer";
    this.el.placeholder = placeholder;
    this.el.autocomplete = "off";
    this.el.spellcheck = true;
    this.last = "";
    this.el.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    this.el.addEventListener("compositionend", () => {
      this.composing = false;
      this.changed();
    });
    this.el.addEventListener("input", () => this.changed());
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey) return;
      e.preventDefault();
      // An unfinished composition is committed by the input method, not sent.
      if (e.isComposing || this.composing) return;
      this.submitNow();
    });
  }

  private changed(): void {
    if (this.el.value !== this.last) {
      this.last = this.el.value;
      this.rev += 1;
    }
  }

  /** The text written so far. */
  text(): string {
    return this.el.value;
  }

  /** The draft's revision: it moves on with every change of the text. */
  revision(): number {
    return this.rev;
  }

  /** Whether it is read-only now. */
  locked(): boolean {
    return this.el.readOnly;
  }

  /** Replace the text with `text`, the caret at its end. */
  setText(text: string): void {
    this.el.value = text;
    this.el.setSelectionRange(text.length, text.length);
    this.last = text;
    this.rev += 1;
  }

  /** Lock (read-only, no sending) or unlock the input. */
  setLocked(locked: boolean): void {
    this.el.readOnly = locked;
  }

  setPlaceholder(p: string): void {
    this.el.placeholder = p;
  }

  /** Enter or the Send button: non-blank text is submitted, and stays. */
  submitNow(): void {
    if (this.el.readOnly || this.composing) return;
    if (this.el.value.trim() !== "") this.onSubmit(this.el.value);
  }
}
