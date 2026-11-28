/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// What holds the reload and what does not: a tab without session storage, a
// project search, an open project window, a stream that fails at once, and
// kept texts of a form the person may no longer see.
import {test, expect, beforeEach, afterEach} from "bun:test";
const {noteVersion, newVersion, resetVersion} = await import("../assets/work/web-version.ts");
const {setReloader, mayReloadFor} = await import("../assets/work/reload-guard.ts");
const {pending, resetDrafts, savedDrafts} = await import("../assets/work/draft-store.ts");
const {resetForms, keepFormRoles} = await import("../assets/work/form-drafts.ts");
const {watchVersion, BAR_TEXT, BUTTON_TEXT} = await import("../assets/work/version-banner.ts");
const {resetSends} = await import("../assets/work/pending-sends.ts");
const {follow} = await import("../assets/work/stream.mjs");
const {authorForm} = await import("../assets/work/repository-author.mjs");
const {cleanDrafts} = await import("./clean-drafts.ts");

class Element {
  children: any[] = []; handlers: any = {}; dataset: any = {}; attributes: any = {}; disabled = false; value = "";
  className = ""; type = ""; parent: Element | null = null; id = ""; open = false;
  constructor(public tagName: string) {}
  append(...nodes: any[]) {for (const n of nodes) if (n instanceof Element) n.parent = this; this.children.push(...nodes);}
  prepend(...nodes: any[]) {for (const n of nodes) if (n instanceof Element) n.parent = this; this.children.unshift(...nodes);}
  replaceChildren(...nodes: any[]) {this.children = []; this.append(...nodes);}
  setAttribute(k: string, v: any) {this.attributes[k] = v;}
  addEventListener(k: string, v: any) {this.handlers[k] = v;}
  remove() {if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null;}
  querySelector(tag: string) {return all(this).slice(1).find(n => n.tagName === tag) ?? null;}
  contains(n: any): boolean {return all(this).includes(n);}
  set textContent(v: any) {this.children = [v];}
  get textContent(): string {return this.children.map(n => typeof n === "object" ? n.textContent : String(n)).join("");}
}
class Store {
  m = new Map<string, string>(); refuse = false;
  getItem(k: string) {if (this.refuse) throw new Error("SecurityError"); return this.m.has(k) ? this.m.get(k)! : null;}
  setItem(k: string, v: string) {if (this.refuse) throw new Error("SecurityError"); this.m.set(k, String(v));}
  removeItem(k: string) {if (this.refuse) throw new Error("SecurityError"); this.m.delete(k);}
}
const all = (n: any): any[] => [n, ...n.children.filter((c: any) => c instanceof Element).flatMap(all)];
const named = (root: any, label: string) => all(root).find(n => n.tagName === "button" && n.textContent === label);
const labelled = (root: any, label: string) => all(root).find(n => n.attributes["aria-label"] === label);
let body: Element, column: Element, chooser: Element, store: Store, reloads: number, watch: any, lives: AbortController[];
const saved = {document: globalThis.document, sessionStorage: (globalThis as any).sessionStorage,
  location: globalThis.location, name: (globalThis as any).name, fetch: globalThis.fetch};
const life = () => {const l = new AbortController(); lives.push(l); return l.signal;};

function page(version = "v1") {
  for (const l of lives) l.abort();
  body = new Element("body"); body.dataset = {webVersion: version, account: "acct-1", csrfCookie: "csrf"};
  column = new Element("div"); chooser = new Element("dialog");
  const search = new Element("input"); chooser.append(search); body.append(column, chooser);
  globalThis.document = {createElement: (t: string) => new Element(t), body, cookie: "",
    querySelector: (s: string) => s === ".col" ? column : s === "#chooser" ? chooser : s === "dialog[open]" ? (chooser.open ? chooser : null) : null,
    getElementById: () => null, addEventListener() {}, removeEventListener() {}} as any;
  resetVersion(); cleanDrafts();
  watch?.stop(); watch = watchVersion();
}
beforeEach(() => {
  store = new Store(); reloads = 0; lives = [];
  (globalThis as any).sessionStorage = store; (globalThis as any).name = "";
  globalThis.location = {pathname: "/app/p/site/settings"} as any;
  setReloader(() => {reloads++;});
  page();
});
afterEach(() => {
  watch?.stop(); watch = null;
  for (const l of lives) l.abort();
  globalThis.document = saved.document; (globalThis as any).sessionStorage = saved.sessionStorage;
  globalThis.location = saved.location; (globalThis as any).name = saved.name; globalThis.fetch = saved.fetch;
});

test("a clean tab without session storage reloads by itself once, remembered by the window name", () => {
  for (const refuse of [false, true]) {
    (globalThis as any).name = "";
    if (refuse) {store.refuse = true; (globalThis as any).sessionStorage = store;}
    else (globalThis as any).sessionStorage = undefined;
    page(); reloads = 0;
    noteVersion("v2");
    expect(reloads).toBe(1);
    // The reloaded page still differs: the bar, no second reload.
    page();
    expect(mayReloadFor("v2")).toBe(false);
    noteVersion("v2");
    expect(reloads).toBe(1);
    expect(watch.bar().textContent).toContain(BAR_TEXT);
  }
  // A window name used for something else is never overwritten: no mark can
  // be kept, so the page does not reload by itself.
  (globalThis as any).name = "other use";
  page(); reloads = 0;
  noteVersion("v3");
  expect(reloads).toBe(0);
  expect((globalThis as any).name).toBe("other use");
});

test("a project search holds the reload only while its window is open; the bar goes into that window", () => {
  chooser.open = true; chooser.children[0].value = "site";
  noteVersion("v2");
  expect(reloads).toBe(0);
  const bar = watch.bar();
  expect(chooser.children[0]).toBe(bar);
  expect(named(bar, BUTTON_TEXT)).toBeTruthy();
  // Closed: the search left in the hidden field holds nothing, and the bar is
  // back above the screen.
  chooser.open = false;
  watch.tick(0);
  expect(column.children[0]).toBe(bar);
  expect(chooser.contains(bar)).toBe(false);
  expect(pending().dirty).toBe(false);
  watch.tick(Date.now() + 60_000);
  expect(reloads).toBe(1);
});

test("a stream that fails at its first check still names the version", async () => {
  for (const type of ["access", "unavailable"]) {
    page();
    const ctrl = new AbortController();
    globalThis.fetch = (async () => new Response(`event: ${type}\ndata: {"web_version":"v4"}\n\n`,
      {headers: {"content-type": "text/event-stream"}})) as any;
    await follow(ctrl.signal, async () => ctrl.abort(), () => {});
    expect(newVersion()).toBe("v4");
  }
});

test("a kept text shown for copying goes away with the role that may see it", () => {
  const repo = {name: "docs", url: "/git/docs.git", base: "main", author: {name: "Old", email: "old@example.org"}};
  const form = (author = repo.author) => authorForm({api: async () => ({}), signal: life()}, "site", {...repo, author});
  labelled(form(), "Git author name").value = "Mine";
  noteVersion("v2"); named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(1);
  page("v2");
  form({name: "Server", email: "s@example.org"});
  expect(body.textContent).toContain("Mine");
  expect(pending().drafts.map((d: any) => d.text)).toEqual(["Mine"]);
  keepFormRoles(() => "owner");
  expect(body.textContent).toContain("Mine");
  // The owner role is gone: the note and the copy a reload would keep go.
  keepFormRoles(() => "admin");
  expect(body.textContent).not.toContain("Mine");
  expect(pending().drafts).toEqual([]);
  expect(savedDrafts()).toEqual([]);
});
