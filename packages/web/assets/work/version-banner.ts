/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// What the page does when the server gives new web files. With nothing typed,
// nothing being sent and nothing shown once, it reloads by itself, at most
// once for one version. Otherwise a bar at the top of every screen offers the
// reload; its button keeps the drafts for the next page, or says why it must
// wait. When nothing holds the reload any more, the page reloads after a
// pause without input.
import {el, button} from "./ui.mjs";
import {onNewVersion} from "./web-version.mjs";
import {addSource, pending, persist, type Pending} from "./draft-store.mjs";
import {mayReloadFor, markReloadFor, reloadPage} from "./reload-guard.mjs";

export const BAR_TEXT = "Вышла новая версия — обновить";
export const BUTTON_TEXT = "Обновить";
/// The pause without input before a reload once nothing holds it.
export const IDLE_MS = 5000;
const CHECK_MS = 1000;
const NOT_SAVED = "Браузер не дал сохранить черновики, поэтому страница не обновлена. Отправьте или скопируйте набранный текст и нажмите «Обновить» ещё раз.";

/// Whether the page may reload by itself now for `version`.
export function decide(state: Pending, version: string): "reload" | "bar" {
  const clear = !state.dirty && !state.blockers.length && !state.drafts.length;
  return clear && mayReloadFor(version) ? "reload" : "bar";
}

/// Reload by itself for `version`, once. `false` when this tab already did.
function reloadOnce(version: string): boolean {
  if (!markReloadFor(version)) return false;
  reloadPage();
  return true;
}

export type Pressed = "reloaded" | "waiting" | "not-saved";

/// The button: keep the drafts and reload, or say what must happen first.
export function refreshNow(version: string): {result: Pressed; reasons: string[]} {
  const state = pending();
  if (state.blockers.length) return {result: "waiting", reasons: state.blockers};
  if (!persist(state.drafts)) return {result: "not-saved", reasons: [NOT_SAVED]};
  markReloadFor(version);
  reloadPage();
  return {result: "reloaded", reasons: []};
}

export interface VersionWatch {
  bar(): HTMLElement | null;
  /// One idle check, as the timer makes it; `now` in milliseconds.
  tick(now?: number): void;
  stop(): void;
}

/// Follow new versions for this page.
export function watchVersion(): VersionWatch {
  const document = (globalThis as any).document;
  let bar: HTMLElement | null = null, why: HTMLElement | null = null, version = "";
  let lastInput = Date.now(), timer: any = null;
  const touched = () => { lastInput = Date.now(); };
  const events = ["input", "keydown", "pointerdown", "change"];
  for (const type of events) document?.addEventListener?.(type, touched, true);
  // A project search delays the automatic reload while its window is open.
  // It is not sent, so the button does not keep it; a closed window keeps
  // no search.
  const dropSearch = addSource({
    dirty: () => {
      const chooser = document?.querySelector?.("#chooser");
      return Boolean(chooser?.open && chooser.querySelector?.("input")?.value?.trim?.());
    },
    blockers: () => [],
    save: () => [],
  });

  function explain(reasons: string[]) {
    why?.replaceChildren(...reasons.map(text => el("li", "", text)));
  }
  // An open modal window makes the rest of the page inert: the bar goes into
  // that window while it is open, and back above the screen when it closes.
  function place() {
    if (!bar) return;
    const modal = document?.querySelector?.("dialog[open]");
    const home = modal ?? document?.querySelector?.(".col") ?? document?.body;
    if (!home?.prepend || home.contains?.(bar)) return;
    bar.remove();
    home.prepend(bar);
  }
  // A window opens or closes when its `open` attribute changes.
  let watcher: any = null;
  function follow() {
    const Observer = (globalThis as any).MutationObserver;
    const root = document?.body;
    if (watcher || !Observer || !root) return;
    watcher = new Observer(() => place());
    watcher.observe(root, {subtree: true, attributes: true, attributeFilter: ["open"]});
  }
  function show() {
    if (!bar) {
      why = el("ul", "version-bar__why");
      const go = button(BUTTON_TEXT, "btn btn--primary version-bar__go", () => {
        lastInput = Date.now();
        explain(refreshNow(version).reasons);
      });
      bar = el("div", "version-bar", el("strong", "version-bar__text", BAR_TEXT), go, why);
      bar.setAttribute("role", "status");
    }
    place();
    follow();
    if (!timer && mayReloadFor(version)) timer = setInterval(() => tick(), CHECK_MS);
  }
  function tick(now = Date.now()) {
    place();
    if (!version || now - lastInput < IDLE_MS) return;
    if (!mayReloadFor(version)) { clearInterval(timer); timer = null; return; }
    if (decide(pending(), version) === "reload") reloadOnce(version);
  }
  const unsubscribe = onNewVersion(next => {
    version = next;
    if (decide(pending(), next) === "reload" && reloadOnce(next)) return;
    explain([]);
    show();
  });
  return {
    bar: () => bar,
    tick,
    stop() {
      unsubscribe(); dropSearch(); clearInterval(timer); timer = null;
      watcher?.disconnect?.(); watcher = null;
      for (const type of events) document?.removeEventListener?.(type, touched, true);
    },
  };
}
