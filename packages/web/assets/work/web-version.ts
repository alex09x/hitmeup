/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The version of the web files. The page keeps the version its shell was
// given with as its own and never takes another one from an API answer. A
// different version in an answer or in the live stream means the server
// gives new web files; an answer without a version changes nothing.

export const VERSION_HEADER = "hmu-web-version";

type Listener = (version: string) => void;
let own: string | null | undefined;
let newest: string | null = null;
const listeners = new Set<Listener>();

/// The version of this page, read once from its shell. `null` when the shell
/// has none: such a page compares nothing.
export function pageVersion(): string | null {
  if (own === undefined) {
    const value = (globalThis as any).document?.body?.dataset?.webVersion;
    own = typeof value === "string" && value.trim() && !value.includes("{{") ? value.trim() : null;
  }
  return own;
}

/// The newer version seen, if any.
export function newVersion(): string | null { return newest; }

/// Note a version from the server. Listeners hear each different version once.
export function noteVersion(value: unknown): void {
  if (typeof value !== "string") return;
  const version = value.trim();
  const mine = pageVersion();
  if (!version || !mine || version === mine || version === newest) return;
  newest = version;
  for (const listener of [...listeners]) {
    try { listener(version); } catch (error) { console.error(error); }
  }
}

/// Note the version header of a fetch answer, also of a refusal.
export function noteAnswer(response: any): void {
  noteVersion(response?.headers?.get?.(VERSION_HEADER));
}

export function onNewVersion(listener: Listener): () => void {
  listeners.add(listener);
  if (newest) listener(newest);
  return () => { listeners.delete(listener); };
}

/// Tests start each page afresh.
export function resetVersion(): void { own = undefined; newest = null; listeners.clear(); }
