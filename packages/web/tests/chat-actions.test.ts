/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {test, expect, mock} from "bun:test";
import {uploadFile, downloadFile, MAX_FILE_BYTES} from "../assets/work/chat-files.ts";
import {markVisibleReads} from "../assets/work/chat-unread.ts";
// Browser modules use their compiled public names. Exercise the real TS source in Bun.
mock.module("../assets/work/chat-files.mjs", () => ({uploadFile, downloadFile, MAX_FILE_BYTES, MAX_FILES: 8}));
const {composer, messageActions} = await import("../assets/work/chat-actions.ts");

class Element {
  children: any[] = []; handlers = {}; dataset = {}; attributes = {}; disabled = false; value = "";
  constructor(public tagName) {}
  parent: Element|null=null;
  append(...nodes) {for(const node of nodes)if(node instanceof Element)node.parent=this;this.children.push(...nodes);}
  replaceChildren(...nodes) {this.children = nodes;}
  setAttribute(k, v) {this.attributes[k] = v;}
  addEventListener(k, v) {this.handlers[k] = v;}
  remove() {if(this.parent)this.parent.children=this.parent.children.filter(node=>node!==this);this.parent=null;}
  set textContent(v) {this.children = [v];}
  get textContent() {return this.children.map(n => typeof n === "object" ? n.textContent : n).join("");}
}
globalThis.document = {createElement: tag => new Element(tag), body: {dataset: {csrfCookie: "csrf"}}, cookie: "csrf=test"} as any;
const nodes = (n): any[] => [n, ...n.children.filter(x => x instanceof Element).flatMap(nodes)];
const named = (n, label) => nodes(n).find(x => x.tagName === "button" && x.textContent === label);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const context = api => ({api, scope: "/projects/test", project: "test", user: "me", signal: new AbortController().signal});
function type(box, text) {const area = nodes(box).find(n => n.tagName === "textarea"); area.value = text; area.oninput(); return area;}

test("uncertain send retries an identical key and body and blocks double submission", async () => {
  const calls = []; let release;
  const ctx = context(async (path, opts) => {calls.push({path, ...opts}); if (calls.length === 1) await new Promise((_, reject) => {release = reject;}); return {message: {id: "m"}};});
  let sent = 0; const box = composer(ctx, {address: "#team", replyTo: "parent", key: "draft", onSent: () => sent++});
  const area = type(box, "hello"); named(box, "Send").handlers.click(); named(box, "Send").handlers.click();
  expect(calls.length).toBe(1); release(new Error("offline")); await tick();
  expect(area.disabled).toBe(true); named(box, "Retry send").handlers.click(); await tick();
  expect(calls[0].path).toBe("/projects/test/messages"); expect(calls[0].body).toEqual({chat: "#team", body: "hello", reply_to: "parent", attachments: []});
  expect(calls[1].key).toBe(calls[0].key); expect(calls[1].body).toEqual(calls[0].body); expect(sent).toBe(1); expect(area.value).toBe("");
});

test("definite refusal keeps an editable draft; proposed has its own notice", async () => {
  let calls = 0;
  const ctx = context(async () => {if (!calls++) throw Object.assign(new Error("Denied"), {status: 403}); return {status: "proposed"};});
  const box = composer(ctx, {address: "@person", key: "one"}); const area = type(box, "keep");
  named(box, "Send").handlers.click(); await tick(); expect(area.value).toBe("keep"); expect(area.disabled).toBe(false);
  named(box, "Send").handlers.click(); await tick(); expect(box.textContent).toContain("Proposed.");
});

test("late send cannot clear a replacement chat draft or notify its parent", async () => {
  let release, sent = 0; const ctx = context(() => new Promise(resolve => {release = resolve;}));
  const old = composer(ctx, {address: "#old", key: "draft", onSent: () => sent++}); type(old, "old"); named(old, "Send").handlers.click();
  const fresh = composer(ctx, {address: "#new", key: "draft"}); const area = type(fresh, "new");
  release({message: {id: "m"}}); await tick(); expect(area.value).toBe("new"); expect(sent).toBe(0);
  ctx.user = "other"; named(fresh, "Send").handlers.click(); expect(area.value).toBe("new");
});

test("actions use real routes and expose only granted controls", async () => {
  const calls = []; const ctx = context(async (p, o) => {calls.push([p, o]); return {};});
  const msg = {id: "m/1", from: {id: "other"}, body: "text"};
  const read = messageActions(ctx, msg, {canPost: false});
  expect(named(read, "Edit")).toBeUndefined(); expect(named(read, "Done for me")).toBeUndefined(); expect(named(read, "Who got it")).toBeUndefined();
  let changed = 0; const box = messageActions(ctx, msg, {canPost: true, canPin: true, wake: true, onChanged: () => changed++});
  named(box, "Pin").handlers.click(); await tick();
  expect(calls[0][0]).toBe("/projects/test/messages/m%2F1/pin"); expect(calls[0][1].method).toBe("PUT");
  named(box, "Done for me").handlers.click(); await tick(); expect(calls[1][0]).toBe("/projects/test/deliveries/m%2F1/ack"); expect(changed).toBe(2);
});

test("attachment bounds and expired downloads refuse before fetching", async () => {
  const ctx = context(async () => ({}));
  await expect(uploadFile(ctx, {size: MAX_FILE_BYTES + 1})).rejects.toThrow("50 MiB");
  await expect(downloadFile(ctx, {expired: true})).rejects.toThrow("expired");
  await expect(downloadFile(ctx, {sha256: "../unsafe"})).rejects.toThrow("identifier");
});

test("attachment-only drafts do not upload or send", async () => {
  let calls=0;
  const box=composer(context(async()=>{calls++;}),{address:"#files",key:"files-only"});
  const input=nodes(box).find(n=>n.tagName==="input");
  input.files=[new File(["hello"],"note.txt")];input.onchange();
  expect(named(box,"Send").disabled).toBe(true);
  named(box,"Send").handlers.click();await tick();expect(calls).toBe(0);
});

test("repeated Edit clicks keep one editor",()=>{
  const box=messageActions(context(async()=>({})),{id:"single",from:{id:"me"},body:"original"},{canPost:true});
  named(box,"Edit").handlers.click();named(box,"Edit").handlers.click();
  expect(nodes(box).filter(n=>n.tagName==="textarea").length).toBe(1);
  named(box,"Cancel edit").handlers.click();named(box,"Edit").handlers.click();
  expect(nodes(box).filter(n=>n.tagName==="textarea").length).toBe(1);
});

test("binary upload and download send expired sessions to login",async()=>{
  const oldFetch=globalThis.fetch,oldLocation=globalThis.location,redirects=[];
  globalThis.fetch=(async()=>new Response("expired",{status:401})) as any;
  globalThis.location={pathname:"/app/p/test/chats",replace:path=>redirects.push(path)} as any;
  try{
    await expect(uploadFile(context(async()=>({})),new File(["body"],"note.txt"))).rejects.toThrow("session expired");
    await expect(downloadFile(context(async()=>({})),{name:"note.txt",sha256:"a".repeat(64)})).rejects.toThrow("session expired");
    expect(redirects).toEqual(Array(2).fill("/login?next=%2Fapp%2Fp%2Ftest%2Fchats"));
  }finally{globalThis.fetch=oldFetch;globalThis.location=oldLocation;}
});

test("invalid invisible and blank file names refuse before reading bytes",async()=>{
  for(const name of ["   ","invisible\u200b.txt"])
    await expect(uploadFile(context(async()=>({})),{size:1,name})).rejects.toThrow("plain file name");
});

test("visible read retries a transient failure without a DOM change",async()=>{
  const oldIntersection=globalThis.IntersectionObserver,oldMutation=globalThis.MutationObserver;
  const oldVisibility=document.visibilityState,oldAdd=document.addEventListener;
  const abort=new AbortController();let calls=0;
  globalThis.IntersectionObserver=class {
    constructor(public callback){}
    observe(target){this.callback([{target,isIntersecting:true}]);}
    disconnect(){}
  } as any;
  globalThis.MutationObserver=class {observe(){} disconnect(){}} as any;
  Object.assign(document,{visibilityState:"visible",addEventListener:()=>{}});
  try{
    const root={querySelectorAll:()=>[{dataset:{messageId:"visible"},isConnected:true}]};
    markVisibleReads(root as any,{...context(async()=>{calls++;if(calls===1)throw new Error("offline");}),signal:abort.signal});
    await new Promise(resolve=>setTimeout(resolve,350));expect(calls).toBe(2);
  }finally{
    abort.abort();globalThis.IntersectionObserver=oldIntersection;globalThis.MutationObserver=oldMutation;
    Object.assign(document,{visibilityState:oldVisibility,addEventListener:oldAdd});
  }
});

test("upload hashes bytes, sends authenticated binary, and refuses a changed account", async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = (async (url, opts) => {calls.push([url, opts]); return new Response("{}", {status: 201});}) as any;
  try {
    const ctx = context(async () => ({})), file = new File(["hello"], "hello.txt", {type: "text/plain"});
    const attachment = await uploadFile(ctx, file);
    expect(attachment.sha256).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    expect(calls[0][0]).toBe("/v1/projects/test/blobs/" + attachment.sha256);
    expect(calls[0][1].headers["Hmu-CSRF"]).toBe("test"); expect(calls[0][1].credentials).toBe("same-origin");
    await expect(uploadFile(ctx, {size: 1, name: "safe", arrayBuffer: async () => {ctx.user = "another"; return new Uint8Array([1]).buffer;}})).rejects.toThrow("access changed");
    expect(calls.length).toBe(1);
  } finally {globalThis.fetch = original;}
});

test("own edit uses PATCH; uncertain actions retain their body and key", async () => {
  const calls = []; let fail = true;
  const ctx = context(async (path, opts) => {calls.push([path, opts]); if (fail) {fail = false; throw new Error("offline");} return {};});
  const box = messageActions(ctx, {id: "mine", from: {id: "me"}, body: "before"}, {canPost: true});
  named(box, "Edit").handlers.click(); const editor = nodes(box).find(n => n.tagName === "textarea"); editor.value = "after";
  named(box, "Save edit").handlers.click(); await tick(); editor.value = "changed later";
  named(box, "Retry action").handlers.click(); await tick();
  expect(calls[0][1].method).toBe("PATCH"); expect(calls[1][1].body).toEqual({body: "after"}); expect(calls[1][1].key).toBe(calls[0][1].key);
});
