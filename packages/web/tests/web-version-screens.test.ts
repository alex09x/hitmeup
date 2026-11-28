/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Drafts and unfinished writes of screens the person left still hold the
// reload; file answers name the web version; kept edits and groups come back
// only where they still fit.
import {test, expect, mock, beforeEach, afterEach} from "bun:test";
import {uploadFile, downloadFile, MAX_FILE_BYTES} from "../assets/work/chat-files.ts";
mock.module("../assets/work/chat-files.mjs", () => ({uploadFile, downloadFile, MAX_FILE_BYTES, MAX_FILES: 8}));
const {messageActions, clearChatDrafts} = await import("../assets/work/chat-actions.ts");
const {noteVersion, newVersion, resetVersion} = await import("../assets/work/web-version.ts");
const {setReloader, mayReloadFor} = await import("../assets/work/reload-guard.ts");
const {pending, resetDrafts, savedDrafts} = await import("../assets/work/draft-store.ts");
const {trackFields, resetForms} = await import("../assets/work/form-drafts.ts");
const {watchVersion, BUTTON_TEXT} = await import("../assets/work/version-banner.ts");
const {visitDrafts, clearCommentDrafts} = await import("../assets/work/comment-state.mjs");
const {drawDetail, resetUnknownWrites} = await import("../assets/work/detail.mjs");

class Element {
  children: any[] = []; handlers: any = {}; dataset: any = {}; attributes: any = {}; disabled = false; value = "";
  className = ""; type = ""; parent: Element | null = null; id = ""; options?: any[]; connected?: boolean;
  classList = {toggle() {}, add() {}};
  constructor(public tagName: string) {}
  append(...nodes: any[]) {for (const n of nodes) if (n != null) {if (n instanceof Element) n.parent = this; this.children.push(n);}}
  prepend(...nodes: any[]) {for (const n of nodes) if (n instanceof Element) n.parent = this; this.children.unshift(...nodes);}
  replaceChildren(...nodes: any[]) {this.children = []; this.append(...nodes);}
  setAttribute(k: string, v: any) {this.attributes[k] = v;}
  getAttribute(k: string) {return this.attributes[k];}
  addEventListener(k: string, v: any) {this.handlers[k] = v;}
  remove() {if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null;}
  querySelectorAll(selector: string) {
    const tags = selector.split(",").map(s => s.trim());
    return all(this).slice(1).filter(n => tags.includes(n.tagName));
  }
  querySelector(selector: string) {return this.querySelectorAll(selector)[0] ?? null;}
  contains(n: any): boolean {return all(this).includes(n);}
  // A node drawn for a screen counts as shown unless it was taken out.
  get isConnected(): boolean {return this.connected ?? (this.parent ? this.parent.isConnected : true);}
  get nodeType() {return 1;}
  set textContent(v: any) {this.children = [v];}
  get textContent(): string {return this.children.map(n => typeof n === "object" ? n.textContent : String(n)).join("");}
}
class Store {
  m = new Map<string, string>();
  getItem(k: string) {return this.m.has(k) ? this.m.get(k)! : null;}
  setItem(k: string, v: string) {this.m.set(k, String(v));}
  removeItem(k: string) {this.m.delete(k);}
}
const all = (n: any): any[] => [n, ...n.children.filter((c: any) => c instanceof Element).flatMap(all)];
const named = (root: any, label: string) => all(root).find(n => n.tagName === "button" && n.textContent === label);
const labelled = (root: any, label: string) => all(root).find(n => n.attributes["aria-label"] === label);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let body: Element, store: Store, reloads: number, watch: any, lives: AbortController[];
const saved = {document: globalThis.document, sessionStorage: (globalThis as any).sessionStorage,
  location: globalThis.location, Node: (globalThis as any).Node, fetch: globalThis.fetch};
const life = () => {const l = new AbortController(); lives.push(l); return l;};
const press = () => named(watch.bar(), BUTTON_TEXT).handlers.click();

function page(version = "v1") {
  for (const l of lives) l.abort();
  body = new Element("body"); body.connected = true;
  body.dataset = {webVersion: version, account: "acct-1", csrfCookie: "csrf"};
  const content = new Element("main"); content.id = "content"; body.append(content);
  globalThis.document = {createElement: (t: string) => new Element(t), body, cookie: "", querySelector: () => null,
    getElementById: (id: string) => all(body).find(n => n.id === id) ?? null,
    addEventListener() {}, removeEventListener() {}} as any;
  resetVersion(); resetDrafts(); resetForms(); clearChatDrafts(); clearCommentDrafts(); resetUnknownWrites();
  watch?.stop(); watch = watchVersion();
}
beforeEach(() => {
  store = new Store(); reloads = 0; lives = [];
  (globalThis as any).sessionStorage = store; (globalThis as any).Node = Element;
  globalThis.location = {pathname: "/app/p/site"} as any;
  setReloader(() => {reloads++;});
  page();
});
afterEach(() => {
  watch?.stop(); watch = null;
  for (const l of lives) l.abort();
  globalThis.document = saved.document; (globalThis as any).sessionStorage = saved.sessionStorage;
  globalThis.location = saved.location; (globalThis as any).Node = saved.Node; globalThis.fetch = saved.fetch;
});

test("a form left for another screen still holds the reload and comes back there", () => {
  const first = life(), note = new Element("textarea");
  trackFields({key: "note", label: "Return note", fields: {note}, rev: 3, signal: first.signal});
  note.value = "please fix";
  first.abort();
  globalThis.location = {pathname: "/app/p/site/chats"} as any;
  noteVersion("v2");
  expect(reloads).toBe(0);
  expect(watch.bar()).not.toBeNull();
  // Back on its screen the draft is in its field again, and still a draft.
  globalThis.location = {pathname: "/app/p/site"} as any;
  const again = new Element("textarea");
  expect(trackFields({key: "note", label: "Return note", fields: {note: again}, rev: 3, signal: life().signal})).toBeNull();
  expect(again.value).toBe("please fix");
  expect(pending().dirty).toBe(true);
  // The button keeps a draft left on another screen for the next page.
  again.value = "";
  const gone = new Element("textarea");
  const other = life();
  trackFields({key: "spec", label: "Specification", fields: {spec: gone}, rev: 3, signal: other.signal});
  gone.value = "spec edit"; other.abort();
  press();
  expect(reloads).toBe(1);
  expect(store.getItem("hmu.web.drafts")).toContain("spec edit");
});

test("comment drafts and an open message editor of a left screen hold the reload", () => {
  const visit = life();
  const state = visitDrafts(visit.signal, "/projects/site/requests/r1", "writer");
  state.rev = 2; state.note = "Note on r1";
  const ctx = {api: async () => ({}), scope: "/projects/site", project: "site", user: "me", signal: visit.signal};
  const box = messageActions(ctx, {id: "m1", from: {id: "me"}, body: "text", edited_at: "t1"}, {canPost: true});
  named(box, "Edit").handlers.click();
  expect(box.dataset.open).toBe("true");
  labelled(box, "Edit message").value = "my edit";
  visit.abort();
  noteVersion("v2");
  expect(reloads).toBe(0);
  const kinds = pending().drafts.map((d: any) => d.kind).sort();
  expect(kinds).toEqual(["comments", "edit"]);
  // Back on the screen both come back.
  const back = life();
  expect(visitDrafts(back.signal, "/projects/site/requests/r1", "writer").note).toBe("Note on r1");
  const again = messageActions({...ctx, signal: back.signal}, {id: "m1", from: {id: "me"}, body: "text", edited_at: "t1"}, {canPost: true});
  expect(labelled(again, "Edit message").value).toBe("my edit");
});

test("a message edited and changed back is another revision: the kept edit is shown, not reopened", () => {
  const first = life();
  const ctx = {api: async () => ({}), scope: "/projects/site", project: "site", user: "me", signal: first.signal};
  const box = messageActions(ctx, {id: "m2", from: {id: "me"}, body: "same text", edited_at: "t1"}, {canPost: true});
  named(box, "Edit").handlers.click();
  labelled(box, "Edit message").value = "my edit";
  noteVersion("v2"); press(); expect(reloads).toBe(1);
  page("v2");
  const again = messageActions({...ctx, signal: life().signal}, {id: "m2", from: {id: "me"}, body: "same text", edited_at: "t3"}, {canPost: true});
  expect(labelled(again, "Edit message")).toBeUndefined();
  expect(again.textContent).toContain("my edit");
  // Folded message actions open, so the kept text is in view.
  expect(again.dataset.open).toBe("true");
  expect(savedDrafts()).toEqual([]);
});

test("a new Request keeps the group it was written in, also a default one", () => {
  const select = (value: string, options: string[]) => {
    const s = new Element("select"); s.options = options.map(v => ({value: v})); s.value = value; return s;
  };
  const title = new Element("textarea"), group = select("#dev", ["#dev"]);
  trackFields({key: "request", label: "Новый запрос", fields: {title, group}, always: ["group"], signal: life().signal});
  title.value = "Fix the login";
  noteVersion("v2"); press(); expect(reloads).toBe(1);
  page("v2");
  // Another group is the default now: the kept text goes back with its own.
  const title2 = new Element("textarea"), group2 = select("#ops", ["#ops", "#dev"]);
  let restored: any = null;
  trackFields({key: "request", label: "Новый запрос", fields: {title: title2, group: group2}, always: ["group"],
    signal: life().signal, onRestore: values => {restored = values;}});
  expect(title2.value).toBe("Fix the login");
  expect(group2.value).toBe("#dev");
  expect(restored).toEqual({title: "Fix the login", group: "#dev"});

  // When its group is gone, nothing goes in: the text is shown for copying.
  noteVersion("v3"); press(); expect(reloads).toBe(2);
  page("v3");
  const title3 = new Element("textarea"), group3 = select("#ops", ["#ops"]);
  const note = trackFields({key: "request", label: "Новый запрос", fields: {title: title3, group: group3}, always: ["group"], signal: life().signal});
  expect(title3.value).toBe("");
  expect(group3.value).toBe("#ops");
  expect(note!.textContent).toContain("Fix the login");
});

const request = (rev: number, mayPost = true) => ({id: "r", code: "r", name: "r", title: "Request", state: "shaping", rev,
  may_post: mayPost, spec: "Spec", shape: {status: "manual"}, comments_local: true, comment_fields: {}, comments: []});
const detailCtx = (signal: AbortSignal, api: any) => ({signal, role: "owner", project: "site", scope: "/projects/site",
  request: "r", api, refresh: async () => {}, link: () => "/"});

test("a specification save without an answer holds every reload until a newer revision is read", async () => {
  let fail = true, obj = request(4);
  const api = async (_path: string, opts: any = {}) => {
    if (!opts.method) return obj;
    if (fail) throw new TypeError("offline");
    return {};
  };
  const visit = life();
  const root = await drawDetail(detailCtx(visit.signal, api));
  labelled(root, "Specification").value = "New spec";
  named(root, "Save specification").handlers.click();
  await tick(); await tick();
  // Leaving the screen does not settle it.
  visit.abort();
  noteVersion("v2");
  press();
  expect(reloads).toBe(0);
  expect(watch.bar().textContent).toContain("неизвестен");
  // A read at the same revision says nothing; a newer one shows the result.
  await drawDetail(detailCtx(life().signal, api));
  expect(pending().blockers.join(" ")).toContain("неизвестен");
  obj = request(5);
  await drawDetail(detailCtx(life().signal, api));
  expect(pending().blockers).toEqual([]);
});

test("a kept specification of an object the person may no longer write to is dropped unseen", async () => {
  const visit = life();
  const root = await drawDetail(detailCtx(visit.signal, async () => request(4)));
  labelled(root, "Specification").value = "My spec";
  visit.abort();
  expect(savedDrafts().map((d: any) => d.text)).toEqual(["My spec"]);
  // Still a member of the project, but no longer a writer of its group.
  await drawDetail(detailCtx(life().signal, async () => request(4, false)));
  expect(savedDrafts()).toEqual([]);
});

test("file uploads and downloads name the web version too", async () => {
  const ctx = {scope: "/projects/site", user: "me", signal: new AbortController().signal};
  globalThis.fetch = (async () => new Response("", {status: 500, headers: {"hmu-web-version": "v7"}})) as any;
  const file = {name: "a.txt", size: 3, type: "text/plain", arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer};
  await expect(uploadFile(ctx, file)).rejects.toThrow("File upload failed");
  expect(newVersion()).toBe("v7");
  page();
  globalThis.fetch = (async () => new Response("", {status: 404, headers: {"hmu-web-version": "v8"}})) as any;
  await expect(downloadFile(ctx, {name: "a.txt", sha256: "a".repeat(64)})).rejects.toThrow("File download failed");
  expect(newVersion()).toBe("v8");
});

test("the marks of automatic reloads last as long as the tab", () => {
  noteVersion("v2");
  for (let n = 3; n < 80; n++) {page(); noteVersion("v" + n);}
  expect(reloads).toBe(78);
  page(); noteVersion("v2");
  expect(reloads).toBe(78);
  expect(mayReloadFor("v2")).toBe(false);
});
