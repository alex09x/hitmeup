/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A tab reloads by itself at most once for one new version. The marks live
// for the whole life of the tab, one for each version the tab reloaded for:
// when the page still differs after that reload, or the server goes back to a
// version seen before, however long ago, it shows the bar and never loops.
// They are kept in this tab's session storage and also in the name of the
// window, which a reload keeps in the same tab: when the browser refuses
// session storage, the tab still knows it reloaded. With neither, the page
// never reloads by itself, because it could not tell a loop.

const KEY = "hmu.web.reloaded-for";
const NAME = KEY + "=";

interface Marks {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function session(): Marks | null {
  try { return (globalThis as any).sessionStorage ?? null; } catch { return null; }
}

// The window name of this tab, when it is free or ours: another use of the
// name is never overwritten.
function windowName(): Marks | null {
  const w = globalThis as any;
  try {
    if (typeof w.name !== "string" || (w.name && !w.name.startsWith(NAME))) return null;
  } catch { return null; }
  return {
    getItem: key => key === KEY && w.name.startsWith(NAME) ? w.name.slice(NAME.length) : null,
    setItem: (key, value) => { if (key === KEY) w.name = NAME + value; },
  };
}

function stores(): Marks[] {
  return [session(), windowName()].filter((s): s is Marks => s !== null);
}

function marks(store: Marks): string[] {
  const raw = store.getItem(KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (Array.isArray(list)) return list.filter(v => typeof v === "string");
  } catch { /* The mark of an earlier page: one version as plain text. */ }
  return [raw];
}

/// Whether this tab may still reload by itself for `version`: some place
/// can be read and none of them has the mark.
export function mayReloadFor(version: string): boolean {
  let readable = false;
  for (const store of stores()) {
    try {
      if (marks(store).includes(version)) return false;
      readable = true;
    } catch { /* This place refuses; another may answer. */ }
  }
  return readable;
}

/// Mark the one reload for `version`; `false` when no place kept the mark.
export function markReloadFor(version: string): boolean {
  let kept = false;
  for (const store of stores()) {
    try {
      const list = marks(store).filter(v => v !== version);
      list.push(version);
      // No mark is ever dropped: a dropped one would allow a second reload.
      store.setItem(KEY, JSON.stringify(list));
      if (marks(store).includes(version)) kept = true;
    } catch { /* This place refuses; another may keep it. */ }
  }
  return kept;
}

let reloader: () => void = () => { (globalThis as any).location.reload(); };

/// Load the page again from the server.
export function reloadPage(): void { reloader(); }

/// Tests watch reloads instead of making them.
export function setReloader(next: () => void): void { reloader = next; }
