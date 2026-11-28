/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Building the window's DOM: elements with a class, a test name (the Rust
// views' debug selectors, as `data-test`) and children; text is always set
// as text, never parsed as HTML.

export type Child = Node | string | null | undefined | false;

export type Attrs = {
  class?: string | undefined;
  test?: string | undefined;
  title?: string | undefined;
  role?: string | undefined;
  style?: string | undefined;
  on?: Partial<Record<keyof HTMLElementEventMap, (e: Event) => void>> | undefined;
  [attr: string]: unknown;
};

/** What the window does outside itself: open a page, copy text, the clock. */
export type Shell = {
  openUrl: (url: string) => void;
  copy: (text: string) => void;
  now: () => number;
  /** Open the web board at a one-time link, in a window of the app. */
  openBoard?: (url: string) => void;
  /** Pick a file to attach: its path and size, or nothing. */
  pickFile?: () => Promise<{ path: string; name: string; size: number } | undefined>;
};

/** An element `tag` with `attrs` and `children`. */
export function h<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k === "test") el.dataset.test = String(v);
    else if (k === "on")
      for (const [ev, fn] of Object.entries(v as Record<string, (e: Event) => void>))
        el.addEventListener(ev, fn);
    else if (k === "style") el.setAttribute("style", String(v));
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, children);
  return el;
}

/** Append `children` to `el`, text as text. */
export function append(el: Element, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === "string" ? el.ownerDocument.createTextNode(c) : c);
  }
}

/** A button labelled `label` (its test name too, as in the Rust views), primary or quiet. */
export function button(
  doc: Document,
  label: string,
  primary: boolean,
  onClick?: () => void,
  test = label,
): HTMLButtonElement {
  const b = h(
    doc,
    "button",
    { class: primary ? "btn primary" : "btn", test, type: "button" },
    label,
  );
  if (onClick === undefined) b.disabled = true;
  else b.addEventListener("click", () => onClick());
  return b;
}

const quote = (s: string) => s.replace(/["\\]/g, "\\$&");

/** The element named `test` under `root`, if any. */
export function named(root: ParentNode, test: string): HTMLElement | null {
  return root.querySelector(`[data-test="${quote(test)}"]`);
}

/** Every element named `test` under `root`. */
export function allNamed(root: ParentNode, test: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`[data-test="${quote(test)}"]`)];
}
