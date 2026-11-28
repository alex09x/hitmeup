/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Appearance (crates/hitmeup-desktop-core/src/appearance.rs; Settings › You ›
// Appearance): dark (the Spaces theme), light, or as the system is. Kept on
// this device in one small file (appearance-file.ts, the network side's); a
// missing or unreadable file is dark. No file access here: the window
// imports this.

/** The appearance file in a device's directory. */
export const APPEARANCE = "appearance.json";

/** What the person chose: dark (the default), light, or as the system is now and as it changes. */
export type Appearance = "dark" | "light" | "system";

export const ALL: readonly Appearance[] = ["dark", "light", "system"];

export const parse = (s: unknown): Appearance | undefined => ALL.find((a) => a === s);

const LABELS: Record<Appearance, [string, string]> = {
  dark: ["Dark", "Graphite surfaces; the default."],
  light: ["Light", "Light surfaces, for daylight."],
  system: ["As the system", "Dark or light as the system is; it follows a change."],
};

/** What the choice is called, and what it does. */
export const label = (a: Appearance): [string, string] => LABELS[a];

/** Light or not, when the system is light (`systemLight`) or not. */
export function isLight(a: Appearance, systemLight: boolean): boolean {
  if (a === "system") return systemLight;
  return a === "light";
}
