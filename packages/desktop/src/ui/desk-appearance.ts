/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Appearance on the desk (crates/hitmeup-desktop src/desk_appearance.rs;
// Settings › You › Appearance): dark, light or as the system is; changed at
// once, kept on this device by the network process (a failure to keep it is
// said, the choice still applies). As the system: the window follows the
// system's change.

import { type Appearance, isLight, parse } from "@hitmeup/desktop-core/src/appearance.ts";
import { setLight } from "../theme.ts";
import type { Desk } from "./desk.ts";

const SYSTEM_LIGHT = "(prefers-color-scheme: light)";

export class AppearanceState {
  chosen: Appearance = "dark";
  /** Why the last choice was not kept. */
  note: string | undefined;
  /** How many choices were asked to be kept (the newest one's answer is said). */
  asked = 0;
  /** The system's change is followed (once). */
  private watched = false;

  /** What the network process kept or read: `value` as the choice. */
  set(value: string): void {
    this.chosen = parse(value) ?? "dark";
  }

  /** The system is light now (a window without media queries: not). */
  static systemLight(doc: Document): boolean {
    return doc.defaultView?.matchMedia?.(SYSTEM_LIGHT).matches === true;
  }

  /** Light or not, as chosen (the system's when so). */
  light(doc: Document): boolean {
    return isLight(this.chosen, AppearanceState.systemLight(doc));
  }

  /** Follow the system's change once: drawn again when it changes. */
  watch(d: Desk): void {
    if (this.watched) return;
    this.watched = true;
    const q = d.doc.defaultView?.matchMedia?.(SYSTEM_LIGHT);
    const follow = () => {
      // A desk replaced since (a new sign-in, another CA file) no longer themes the window: it stops following.
      if (!d.el.isConnected) {
        q?.removeEventListener?.("change", follow);
        return;
      }
      if (this.chosen === "system") apply(d);
    };
    q?.addEventListener?.("change", follow);
  }
}

/** The theme as chosen, now. */
export function apply(d: Desk): void {
  setLight(d.doc, d.boards.appearance.light(d.doc), d.platform);
}

/** Choose `a`: drawn at once, kept by the network process. */
export function chooseAppearance(d: Desk, a: Appearance): void {
  const s = d.boards.appearance;
  s.chosen = a;
  s.note = undefined;
  s.watch(d);
  apply(d);
  s.asked += 1;
  const mine = s.asked;
  void d.starter.keepAppearance(a).then((r) => {
    // Only the newest choice's answer is said.
    if (s.asked === mine) appearanceKept(d, r.ok ? undefined : r.why);
  });
  d.notify();
}

/** The network process kept the choice, or says why not. */
export function appearanceKept(d: Desk, why: string | undefined): void {
  d.boards.appearance.note = why === undefined ? undefined : `Not kept for the next start: ${why}`;
  d.notify();
}

/** Open the Appearance pane. */
export function showAppearance(d: Desk): void {
  d.pane = { pane: "appearance" };
  d.notify();
}
