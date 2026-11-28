/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The page notices new web files and reloads, or shows the bar and keeps the
// drafts for the next page.
import {test, expect, mock, beforeEach, afterEach} from "bun:test";
import {uploadFile, downloadFile, MAX_FILE_BYTES} from "../assets/work/chat-files.ts";
mock.module("../assets/work/chat-files.mjs", () => ({uploadFile, downloadFile, MAX_FILE_BYTES, MAX_FILES: 8}));
const {composer, messageActions, keepDraftProjects, clearChatDrafts, showUnplacedChats} = await import("../assets/work/chat-actions.ts");
const {noteVersion, newVersion, pageVersion, resetVersion} = await import("../assets/work/web-version.ts");
const {setReloader, mayReloadFor} = await import("../assets/work/reload-guard.ts");
const {addSource, pending, resetDrafts, savedDrafts} = await import("../assets/work/draft-store.ts");
const {trackFields, holdsDraft, resetForms, settle, showUnplaced} = await import("../assets/work/form-drafts.ts");
const {watchVersion, BAR_TEXT, BUTTON_TEXT, IDLE_MS} = await import("../assets/work/version-banner.ts");
const {api} = await import("../assets/work/data.mjs");
const {follow} = await import("../assets/work/stream.mjs");
const {visitDrafts, clearCommentDrafts} = await import("../assets/work/comment-state.mjs");
const {security} = await import("../assets/work/security.mjs");
const {authorForm} = await import("../assets/work/repository-author.mjs");

class Element {
  children: any[] = []; handlers: any = {}; dataset: any = {}; attributes: any = {}; disabled = false; value = "";
  className = ""; type = ""; parent: Element | null = null; id = "";
  constructor(public tagName: string) {}
  append(...nodes: any[]) {for (const n of nodes) if (n instanceof Element) n.parent = this; this.children.push(...nodes);}
  prepend(...nodes: any[]) {for (const n of nodes) if (n instanceof Element) n.parent = this; this.children.unshift(...nodes);}
  replaceChildren(...nodes: any[]) {this.children = []; this.append(...nodes);}
  setAttribute(k: string, v: any) {this.attributes[k] = v;}
  addEventListener(k: string, v: any) {this.handlers[k] = v;}
  remove() {if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null;}
  querySelectorAll(tag: string) {return all(this).slice(1).filter(n => n.tagName === tag);}
  contains(n: any): boolean {return n === this || this.children.some(c => c instanceof Element && c.contains(n));}
  set textContent(v: any) {this.children = [v];}
  get textContent(): string {return this.children.map(n => typeof n === "object" ? n.textContent : String(n)).join("");}
}
class Store {
  m = new Map<string, string>(); refuse = false;
  getItem(k: string) {return this.m.has(k) ? this.m.get(k)! : null;}
  setItem(k: string, v: string) {if (this.refuse) throw new Error("QuotaExceededError"); this.m.set(k, String(v));}
  removeItem(k: string) {this.m.delete(k);}
}
const all = (n: any): any[] => [n, ...n.children.filter((c: any) => c instanceof Element).flatMap(all)];
const named = (root: any, label: string) => all(root).find(n => n.tagName === "button" && n.textContent === label);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let body: Element, store: Store, reloads: number, watch: any, lives: AbortController[];
const saved = {document: globalThis.document, sessionStorage: (globalThis as any).sessionStorage, location: globalThis.location};

// A new page of the same tab: the same session storage, a fresh module state.
function page(account = "acct-1", version = "v1") {
  body = new Element("body"); body.dataset = {webVersion: version, account, csrfCookie: "csrf"};
  globalThis.document = {createElement: (t: string) => new Element(t), body, cookie: "", querySelector: () => null,
    getElementById: () => null, addEventListener() {}, removeEventListener() {}} as any;
  for (const life of lives) life.abort();
  resetVersion(); resetDrafts(); resetForms(); clearChatDrafts(); clearCommentDrafts();
  watch?.stop(); watch = watchVersion();
}
function chat(text?: string) {
  const life = new AbortController(); lives.push(life);
  const ctx = {api: async () => ({message: {id: "m"}}), scope: "/projects/site", project: "site", user: "me", signal: life.signal};
  const box = composer(ctx, {address: "#dev", key: "main"});
  const area = all(box).find(n => n.tagName === "textarea");
  if (text !== undefined) {area.value = text; area.oninput();}
  return {box, area, ctx};
}
beforeEach(() => {
  store = new Store(); reloads = 0; lives = [];
  (globalThis as any).sessionStorage = store;
  globalThis.location = {pathname: "/app/p/site/chats/%23dev"} as any;
  setReloader(() => {reloads++;});
  page();
});
afterEach(() => {
  watch?.stop(); watch = null;
  for (const life of lives) life.abort();
  globalThis.document = saved.document; (globalThis as any).sessionStorage = saved.sessionStorage; globalThis.location = saved.location;
});

test("the shell version is the page's own; API answers and the stream name another", async () => {
  expect(pageVersion()).toBe("v1");
  const answers = [{"hmu-web-version": "v1"}, {}, {"hmu-web-version": ""}];
  const fetches = mock(async () => new Response("{}", {status: 200, headers: answers.shift() || {"hmu-web-version": "v2"}}));
  const old = globalThis.fetch; globalThis.fetch = fetches as any;
  try {
    for (let i = 0; i < 3; i++) await api("/projects");
    expect(newVersion()).toBeNull();
    expect(reloads).toBe(0);
    globalThis.fetch = (async () => new Response(JSON.stringify({error: {message: "No"}}), {status: 500, headers: {"hmu-web-version": "v2"}})) as any;
    await expect(api("/projects")).rejects.toThrow("No");
    expect(newVersion()).toBe("v2");
    expect(pageVersion()).toBe("v1");
    // A resumed ready event that the page skips still names the version.
    page();
    const ctrl = new AbortController();
    globalThis.fetch = (async () => new Response('event: ready\nid: a\ndata: {"web_version":"v3"}\n\n',
      {headers: {"content-type": "text/event-stream"}})) as any;
    await follow(ctrl.signal, async () => ctrl.abort(), () => {});
    expect(newVersion()).toBe("v3");
  } finally {globalThis.fetch = old;}
});

test("without drafts the page reloads by itself, once for one version", () => {
  noteVersion("v2");
  expect(reloads).toBe(1);
  expect(mayReloadFor("v2")).toBe(false);
  expect(watch.bar()).toBeNull();
  // The next page still differs: the bar, never a loop.
  page();
  noteVersion("v2");
  expect(reloads).toBe(1);
  expect(watch.bar().textContent).toContain(BAR_TEXT);
  watch.tick(Date.now() + IDLE_MS * 2);
  expect(reloads).toBe(1);
  // Another new version may reload once more.
  noteVersion("v3");
  expect(reloads).toBe(2);
});

test("a draft shows the bar; the button keeps it and the next page restores it once", () => {
  chat("half written");
  noteVersion("v2");
  expect(reloads).toBe(0);
  const bar = watch.bar();
  expect(bar.textContent).toContain(BAR_TEXT);
  named(bar, BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(1);
  expect(store.getItem("hmu.web.drafts")).toContain("half written");

  page("acct-1", "v2");
  const {area} = chat();
  expect(area.value).toBe("half written");
  expect(store.getItem("hmu.web.drafts")).toBeNull();
  expect(savedDrafts()).toEqual([]);
  // Nothing was sent by itself, and the draft is a draft again.
  expect(pending().dirty).toBe(true);
});

test("kept drafts stay with the account and are dropped where access is gone", () => {
  chat("for account one");
  noteVersion("v2");
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  page("acct-2", "v2");
  expect(chat().area.value).toBe("");

  page();
  chat("lost access");
  noteVersion("v2");
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  page("acct-1", "v2");
  keepDraftProjects([{name: "other", principal_id: "me"}]);
  expect(chat().area.value).toBe("");
});

test("attached files, an unknown send and recovery codes hold the button with a reason", async () => {
  const {box} = chat("with a file");
  const input = all(box).find(n => n.tagName === "input");
  input.files = [{name: "plan.pdf", size: 10}]; input.onchange();
  noteVersion("v2");
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(0);
  expect(watch.bar().textContent).toContain("#dev");
  expect(watch.bar().textContent).toContain("Отправьте их или уберите");
  named(box, "Remove plan.pdf").handlers.click();

  const codes = addSource({dirty: () => true, blockers: () => ["На экране показаны коды восстановления."], save: () => []});
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(0);
  expect(watch.bar().textContent).toContain("коды восстановления");
  codes();

  const life = new AbortController(); lives.push(life);
  let fail: any;
  const ctx = {api: () => new Promise((_, reject) => {fail = reject;}), scope: "/projects/site", project: "site", user: "me", signal: life.signal};
  const actions = messageActions(ctx, {id: "m1", from: {id: "me"}, body: "text"}, {canPost: true, canPin: true});
  named(actions, "Pin").handlers.click();
  fail(new Error("offline")); await tick();
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(0);
  expect(watch.bar().textContent).toContain("неизвестен");
});

test("a refused browser storage keeps the page", () => {
  chat("keep me");
  noteVersion("v2");
  store.refuse = true;
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(0);
  expect(watch.bar().textContent).toContain("не дал сохранить");
});

test("once nothing holds it, the page reloads after a pause without input", () => {
  const {area} = chat("draft");
  noteVersion("v2");
  expect(reloads).toBe(0);
  area.value = ""; area.oninput();
  watch.tick(Date.now() + 10);
  expect(reloads).toBe(0);
  watch.tick(Date.now() + IDLE_MS + 10);
  expect(reloads).toBe(1);
});

test("an edit and form values come back only at the same revision", () => {
  const life = new AbortController(); lives.push(life);
  const ctx = {api: async () => ({}), scope: "/projects/site", project: "site", user: "me", signal: life.signal};
  const box = messageActions(ctx, {id: "m1", from: {id: "me"}, body: "old text"}, {canPost: true});
  named(box, "Edit").handlers.click();
  // An open editor is a draft even without a change.
  expect(pending().dirty).toBe(true);
  all(box).find(n => n.tagName === "textarea").value = "new text";
  const note = new Element("textarea"), spec = new Element("textarea"); spec.value = "spec r3";
  trackFields({key: "note", label: "Return note", fields: {note}, rev: 3, signal: life.signal});
  trackFields({key: "spec", label: "Specification", fields: {spec}, rev: 3, signal: life.signal});
  expect(holdsDraft(spec)).toBe(false);
  note.value = "please fix"; spec.value = "spec edited";
  expect(holdsDraft(note)).toBe(true);
  noteVersion("v2");
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(1);

  page("acct-1", "v2");
  const life2 = new AbortController(); lives.push(life2);
  const ctx2 = {...ctx, signal: life2.signal};
  const same = messageActions(ctx2, {id: "m1", from: {id: "me"}, body: "old text"}, {canPost: true});
  expect(all(same).find(n => n.tagName === "textarea")?.value).toBe("new text");
  const fresh = new Element("textarea"), newer = new Element("textarea"); newer.value = "spec r4";
  expect(trackFields({key: "note", label: "Return note", fields: {note: fresh}, rev: 3, signal: life2.signal})).toBeNull();
  expect(fresh.value).toBe("please fix");
  const shown = trackFields({key: "spec", label: "Specification", fields: {spec: newer}, rev: 4, signal: life2.signal});
  expect(newer.value).toBe("spec r4");
  expect(shown!.textContent).toContain("spec edited");
  expect(named(shown, "Скопировать")).toBeTruthy();
});

test("a changed message keeps the kept edit readable instead of replacing it", () => {
  const life = new AbortController(); lives.push(life);
  const ctx = {api: async () => ({}), scope: "/projects/site", project: "site", user: "me", signal: life.signal};
  const box = messageActions(ctx, {id: "m2", from: {id: "me"}, body: "first"}, {canPost: true});
  named(box, "Edit").handlers.click();
  all(box).find(n => n.tagName === "textarea").value = "my edit";
  noteVersion("v2");
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  page("acct-1", "v2");
  const life2 = new AbortController(); lives.push(life2);
  const again = messageActions({...ctx, signal: life2.signal}, {id: "m2", from: {id: "me"}, body: "changed by another device"}, {canPost: true});
  expect(all(again).some(n => n.tagName === "textarea")).toBe(false);
  expect(again.textContent).toContain("my edit");
});

test("comment drafts come back at their revision for the review of drafts", () => {
  const life = new AbortController(); lives.push(life);
  const state = visitDrafts(life.signal, "/projects/site/requests/guide", "writer");
  state.rev = 5; state.note = "Return note"; state.drafts = [{id: "d", body: "A comment", anchor: {target: "spec"}}];
  noteVersion("v2");
  named(watch.bar(), BUTTON_TEXT).handlers.click();
  expect(reloads).toBe(1);
  page("acct-1", "v2");
  const life2 = new AbortController(); lives.push(life2);
  const back = visitDrafts(life2.signal, "/projects/site/requests/guide", "writer");
  expect(back.rev).toBe(5);
  expect(back.note).toBe("Return note");
  expect(back.drafts.map((d: any) => d.body)).toEqual(["A comment"]);
});

const life = () => {const l = new AbortController(); lives.push(l); return l.signal;};
const labelled = (root: any, label: string) => all(root).find(n => n.attributes["aria-label"] === label);
const press = () => named(watch.bar(), BUTTON_TEXT).handlers.click();

test("each version reloads the tab by itself at most once, also when it comes back", () => {
  noteVersion("v2"); page(); noteVersion("v3"); page(); noteVersion("v2");
  expect(reloads).toBe(2);
  expect(watch.bar().textContent).toContain(BAR_TEXT);
});

test("a value the form set by itself holds nothing; a typed passkey name holds and comes back", async () => {
  const group = new Element("select"); group.value = "#dev";
  trackFields({key: "request", label: "Новый запрос", fields: {group}, signal: life()});
  group.value = "#ops"; expect(pending().dirty).toBe(true);
  settle(group); expect(pending().dirty).toBe(false);
  const ctx = (signal: AbortSignal) => ({api: async () => ({items: [], unused_recovery_codes: 0}), signal, refresh: async () => {}});
  labelled(await security(ctx(life())), "Passkey name").value = "Laptop";
  noteVersion("v2");
  expect(reloads).toBe(0);
  press(); expect(reloads).toBe(1);
  page("acct-1", "v2");
  expect(labelled(await security(ctx(life())), "Passkey name").value).toBe("Laptop");
});

test("a kept Git author never replaces a newer binding and is dropped for a lost owner", () => {
  const repo = {name: "docs", url: "/git/docs.git", base: "main", author: {name: "Old", email: "old@example.org"}};
  const form = (author = repo.author) => authorForm({api: async () => ({}), signal: life()}, "site", {...repo, author});
  labelled(form(), "Git author name").value = "Mine";
  noteVersion("v2"); press(); expect(reloads).toBe(1);
  page("acct-1", "v2");
  const newer = form({name: "Server", email: "s@example.org"});
  expect(labelled(newer, "Git author name").value).toBe("Server");
  expect(body.textContent).toContain("Mine");

  page();
  labelled(form(), "Git author name").value = "Owner only";
  noteVersion("v2"); press();
  page("acct-1", "v2");
  showUnplaced(undefined, () => "admin");
  expect(body.textContent).not.toContain("Owner only");
  expect(savedDrafts()).toEqual([]);
});

test("comment drafts of other rights are dropped", () => {
  const state = visitDrafts(life(), "/projects/site/requests/r1", "writer");
  state.rev = 2; state.note = "Writer note";
  noteVersion("v2"); press();
  page("acct-1", "v2");
  const back = visitDrafts(life(), "/projects/site/requests/r1", "reader");
  expect(back.note).toBe("");
  expect(savedDrafts()).toEqual([]);
});

test("a new direct message keeps its draft once created; other chat drafts stay readable", () => {
  const ctx = (signal: AbortSignal) => ({api: async () => ({}), scope: "/projects/site", project: "site", user: "me", signal});
  const write = (address: string, text: string) => {
    const area = all(composer(ctx(life()), {address, key: "site|" + address})).find(n => n.tagName === "textarea");
    area.value = text; area.oninput();
  };
  write("dm:@ann", "hello Ann"); write("#ops", "ops note"); write("#closed", "closed note");
  noteVersion("v2"); press(); expect(reloads).toBe(1);
  page("acct-1", "v2");
  const signal = life();
  const box = composer(ctx(signal), {address: "dm-1", key: "site|dm-1", former: {address: "dm:@ann", key: "site|dm:@ann"}});
  expect(all(box).find(n => n.tagName === "textarea").value).toBe("hello Ann");
  showUnplacedChats(ctx(signal), [{kind: "group", ref: "#ops"}, {kind: "group", ref: "#closed", may_post: false}], true);
  expect(body.textContent).toContain("ops note");
  expect(body.textContent).not.toContain("closed note");
});
