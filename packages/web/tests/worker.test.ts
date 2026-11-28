/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {test, expect, beforeEach, afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name: "worker-public-modules", setup(build) {
  build.onResolve({filter: /worker-ui\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/worker-ui.ts"}));
}});
const {machineSettings, projectTeamSettings} = await import("../assets/work/worker-settings.ts");
const {newProject, resetCreation} = await import("../assets/work/worker-project.ts");
const {authorForm} = await import("../assets/work/repository-author.mjs");
const {pending} = await import("../assets/work/draft-store.ts");
const {resetForms} = await import("../assets/work/form-drafts.ts");
const {cleanDrafts} = await import("./clean-drafts.ts");
class Element {
  children: any[] = []; attributes: any = {}; handlers: any = {}; style: any = {}; dataset: any = {};
  value = ""; disabled = false; type = ""; className = "";
  constructor(public tagName: string) {}
  append(...nodes: any[]) { this.children.push(...nodes.filter(n => n != null)); }
  replaceChildren(...nodes: any[]) { this.children = []; this.append(...nodes); }
  setAttribute(k: string, v: any) { this.attributes[k] = v; }
  addEventListener(k: string, fn: any) { this.handlers[k] = fn; }
  click() { return this.disabled ? undefined : this.handlers.click?.(); }
  get textContent(): string { return this.children.map(n => n instanceof Element ? n.textContent : String(n)).join(""); }
  set textContent(v: string) { this.children = [v]; }
}
const old = globalThis.document;
beforeEach(() => { cleanDrafts(); globalThis.document = {createElement: (t: string) => new Element(t)} as any; });
afterEach(() => { globalThis.document = old; });
const all = (n: any): any[] => [n, ...n.children.filter((v: any) => v instanceof Element).flatMap(all)];
const button = (n: any, text: string) => all(n).find(v => v.tagName === "button" && v.textContent === text);
const input = (n: any, label: string) => all(n).find(v => v.attributes["aria-label"] === label);
const worker = {id: "w/1", name: "Mac", report: {templates: ["basic"], roles: [{name: "build", recipe: "dev", tool: "codex", model: "m", family: "f"}], private_key: "DO-NOT-SHOW"}};
test("machines show public reports and revoke only after explicit confirmation", async () => {
  const calls: any[] = [];
  const root = await machineSettings({api: async (p, o = {}) => {calls.push([p, o]); return {items: [worker]};}});
  // The check templates are shown; the old role recipes decide nothing (Jev picks each Run's agent) and are not.
  expect(root.textContent).toContain("basic"); expect(root.textContent).not.toContain("codex");
  expect(root.textContent).not.toContain("DO-NOT-SHOW");
  expect(root.textContent).toContain("hmu worker trust template NAME"); expect(calls.length).toBe(1);
  await button(root, "Revoke machine").click(); expect(calls.length).toBe(1);
  await button(root, "Cancel").click(); expect(calls.length).toBe(1);
  await button(root, "Revoke machine").click(); await button(root, "Confirm revoke").click();
  expect(calls[1]).toMatchObject(["/me/workers/w%2F1", {method: "DELETE"}]);
});
test("team keeps roles by default and adopts only explicitly selected principals", async () => {
  const calls: any[] = [];
  const root = await projectTeamSettings({scope: "/projects/p", role: "admin", api: async (p, o = {}) => {
    calls.push([p, o]); return {mode: "manual",repo:{name:"web",url:"/demo/repo",base:"main"},roles: [{role: "build", principal_id: "agent-1", principal_name: "Builder"}], available_workers: [worker]};
  }});
  expect(calls.length).toBe(1); input(root, "Approved machine").value = worker.id;
  await button(root, "Adopt worker team").click(); expect(calls[1][1].body.adopt).toBeUndefined();
  input(root, "Adopt existing build principal (optional)").value = "agent-1";
  // No field binds a recipe to a role any more.
  expect(input(root, "build recipe override")).toBeUndefined();
  await button(root, "Adopt worker team").click();
  expect(calls[2][1].body).toMatchObject({adopt: {build: "agent-1"}});
  expect(calls[2][1].body.overrides).toBeUndefined();
});
test("new project retries team setup without creating a second project", async () => {
  const calls: any[] = []; let fail = true;
  const root = await newProject({api: async (p, o = {}) => {
    calls.push([p, o]); if (p === "/me/workers") return {items: [worker]};
    if (p === "/projects") return {id: "project-id", name: "demo"};
    if (fail) {fail = false; throw new Error("offline");} return {};
  }});
  input(root, "Project name").value = "demo"; input(root, "Repository URL or local path").value = "/work/repo";
  await button(root,"Create project").click();
  expect(calls.some(([path])=>path==="/projects")).toBe(false);
  input(root,"Git author name").value="Test Owner";input(root,"Git author email").value="owner@example.org";
  input(root, "Approved machine").value = worker.id; input(root, "Approved machine").handlers.change();
  input(root, "Template").value = "basic";
  await button(root, "Create project").click(); expect(root.dataset.projectId).toBe("project-id");
  expect(input(root, "Project name").disabled).toBe(true);
  await button(root, "Retry worker setup").click();
  expect(calls.filter(([p]) => p === "/projects").length).toBe(1);
  expect(calls[2]).toMatchObject(["/projects/demo/worker-team", {method: "PUT", body: {worker_id: "w/1", group: "dev", repo: {name: "work", url: "/work/repo", base: "main"}, template: "basic"}}]);
  expect(calls[3][1].body).toEqual(calls[2][1].body);
});
test("the waiting action saves the selected project's Git identity in place",async()=>{
  const calls:any[]=[];
  const ctx={api:async(path:string,opts:any)=>{calls.push([path,opts]);},signal:new AbortController().signal};
  const root=authorForm(ctx,"second",{name:"docs",url:"/git/docs.git",base:"main"});
  await button(root,"Save Git author").click();expect(calls.length).toBe(0);
  input(root,"Git author name").value="Test Owner";input(root,"Git author email").value="owner@example.org";
  await button(root,"Save Git author").click();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject(["/projects/second/repos/docs/author",{method:"PUT",body:{url:"/git/docs.git",base:"main",author:{name:"Test Owner",email:"owner@example.org"}}}]);
});
test("empty and denied states are honest and do not mutate", async () => {
  const root = await newProject({api: async () => ({items: []})});
  expect(root.textContent).toContain("No approved machines"); expect(button(root, "Create project").disabled).toBe(true);
  const denied = await machineSettings({api: async () => {throw {status: 403};}});
  expect(denied.textContent).toContain("Insufficient rights");
  const team = await projectTeamSettings({scope: "/projects/p", role: "member", api: async () => ({mode: "manual", roles: []})});
  expect(team.textContent).toContain("Manual team"); expect(button(team, "Adopt worker team")).toBeUndefined();
});
test("an unanswered project POST holds the page's reload until an answer settles it", async () => {
  resetForms(); let answer = false;
  const root = await newProject({api: async (p) => {
    if (p === "/me/workers") return {items: [worker]};
    if (p === "/projects") { if (!answer) throw new Error("offline"); return {id: "x", name: "demo"}; }
    return {};
  }});
  input(root, "Project name").value = "demo"; input(root, "Repository URL or local path").value = "/work/repo";
  input(root,"Git author name").value="Test Owner";input(root,"Git author email").value="owner@example.org";
  input(root, "Approved machine").value = worker.id; input(root, "Approved machine").handlers.change();
  input(root, "Template").value = "basic";
  await button(root, "Create project").click();
  expect(pending().blockers.join(" ")).toContain("Whether project demo was created is unknown");
  answer = true; await button(root, "Create project").click();
  expect(pending().blockers).toEqual([]);
});
test("a project created without its team holds every reload after its form is gone, and the form goes on", async () => {
  resetForms(); resetCreation(); let fail = true; const calls: any[] = [];
  const api = async (p: string, o: any = {}) => {
    calls.push([p, o]); if (p === "/me/workers") return {items: [worker]};
    if (p === "/projects") return {id: "project-id", name: "demo"};
    if (fail) throw new Error("offline"); return {};
  };
  const visit = new AbortController();
  const root = await newProject({api, signal: visit.signal} as any);
  input(root, "Project name").value = "demo"; input(root, "Repository URL or local path").value = "/work/repo";
  input(root,"Git author name").value="Test Owner";input(root,"Git author email").value="owner@example.org";
  input(root, "Approved machine").value = worker.id; input(root, "Approved machine").handlers.change();
  input(root, "Template").value = "basic";
  await button(root, "Create project").click();
  // The person goes to the board: the form is gone, the hold is not.
  visit.abort();
  expect(pending().blockers.join(" ")).toContain("Project demo was created");
  const again = await newProject({api, signal: new AbortController().signal} as any);
  expect(input(again, "Project name").value).toBe("demo");
  expect(input(again, "Project name").disabled).toBe(true);
  fail = false; await button(again, "Retry worker setup").click();
  expect(calls.filter(([p]) => p === "/projects").length).toBe(1);
  expect(calls.at(-1)).toMatchObject(["/projects/demo/worker-team", {method: "PUT", body: {worker_id: "w/1", template: "basic"}}]);
  expect(pending().blockers).toEqual([]);
});
