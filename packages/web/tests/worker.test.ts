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
  build.onResolve({filter: /worker-intake\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/worker-intake.ts"}));
}});
const {machineSettings, projectTeamSettings} = await import("../assets/work/worker-settings.ts");
const {newProject, resetCreation, slugOf} = await import("../assets/work/worker-project.ts");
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
test("a project's address comes from its name", () => {
  expect(slugOf("Demo shop")).toBe("demo-shop");
  expect(slugOf("  Café / Bar  ")).toBe("cafe-bar");
  expect(slugOf("hitmeup")).toBe("hitmeup");
  expect(slugOf("Проект")).toBe("");
});

test("a project with no repository is created with no machine at all", async () => {
  const calls: any[] = [];
  const root = await newProject({api: async (p, o = {}) => {
    calls.push([p, o]); if (p === "/me/workers") return {items: []};
    return {id: "notes-id", name: "notes"};
  }});
  input(root, "Project name").value = "Notes";
  await button(root, "Create project").click();
  expect(calls.map(([p]) => p)).toEqual(["/me/workers", "/projects"]);
  expect(root.textContent).toContain("Project created.");
});

test("the new-project screen says only members see it and how to invite", async () => {
  resetCreation();
  const root = await newProject({api: async () => ({items: []})});
  expect(root.textContent).toContain("Only the project's members see it.");
  expect(root.textContent).toContain("Settings → People");
});

test("new project retries team setup without creating a second project", async () => {
  const calls: any[] = []; let fail = true;
  const root = await newProject({api: async (p, o = {}) => {
    calls.push([p, o]); if (p === "/me/workers") return {items: [worker]};
    if (p === "/projects") return {id: "project-id", name: "demo"};
    if (fail) {fail = false; throw new Error("offline");} return {};
  }});
  // No name: nothing is sent.
  input(root, "GitHub repository").value = "/work/repo";
  await button(root,"Create project").click();
  expect(calls.some(([path])=>path==="/projects")).toBe(false);
  // Only a name, a description and the repository: no machine choice (one), no template, no Git author.
  expect(input(root, "Template")).toBeUndefined(); expect(input(root, "Git author name")).toBeUndefined();
  input(root, "Project name").value = "Demo shop"; input(root, "Description").value = "A shop demo.";
  await button(root, "Create project").click(); expect(root.dataset.projectId).toBe("project-id");
  expect(input(root, "Project name").disabled).toBe(true);
  const made = calls.find(([p]) => p === "/projects");
  expect(made?.[1].body).toEqual({name: "demo-shop", display_name: "Demo shop", description: "A shop demo."});
  await button(root, "Retry worker setup").click();
  expect(calls.filter(([p]) => p === "/projects").length).toBe(1);
  expect(calls[2]).toMatchObject(["/projects/demo/worker-team", {method: "PUT", body: {worker_id: "w/1", group: "dev", repo: {name: "work", url: "/work/repo", base: "main"}}}]);
  expect(calls[2][1].body.template).toBeUndefined(); expect(calls[2][1].body.repo.author).toBeUndefined();
  expect(calls[3][1].body).toEqual(calls[2][1].body);
});
test("Prepare: the machine reads the repository and fills every field, all still editable", async () => {
  resetCreation();
  const calls: any[] = []; let polls = 0;
  const answer = {name: "Web Shop", description: "A small web shop.", base: "trunk", note: null};
  const root = await newProject({prepareOptions: {pollMs: 1}, api: async (p, o = {}) => {
    calls.push([p, o]);
    if (p === "/me/workers") return {items: [worker]};
    if (p === "/me/workers/w%2F1/intakes") return {id: "k1", state: "waiting", result: null};
    if (p === "/me/workers/w%2F1/intakes/k1") return ++polls < 3 ? {id: "k1", state: "running", result: null} : {id: "k1", state: "done", result: {ok: true, answer}};
    if (p === "/projects") return {id: "pid", name: "web-shop"};
    return {};
  }} as any);
  input(root, "GitHub repository").value = "https://github.com/a/web-shop";
  await button(root, "Prepare").click();
  expect(calls[1]).toMatchObject(["/me/workers/w%2F1/intakes", {method: "POST", body: {source: "https://github.com/a/web-shop"}}]);
  expect(input(root, "Project name").value).toBe("Web Shop");
  expect(input(root, "Description").value).toBe("A small web shop.");
  expect(input(root, "Base branch").value).toBe("trunk");
  // No Git author, ever: the machine's git config signs the commits.
  expect(input(root, "Git author name")).toBeUndefined();
  // Nothing is created until Create; the owner's edits are what is sent.
  expect(calls.some(([p]) => p === "/projects")).toBe(false);
  input(root, "Description").value = "My shop.";
  await button(root, "Create project").click();
  expect(calls.find(([p]) => p === "/projects")?.[1].body).toEqual({name: "web-shop", display_name: "Web Shop", description: "My shop."});
  expect(calls.at(-1)).toMatchObject(["/projects/web-shop/worker-team", {method: "PUT", body: {
    repo: {name: "work", url: "https://github.com/a/web-shop", base: "trunk"}}}]);
  expect(calls.at(-1)[1].body.repo.author).toBeUndefined();
});
test("Prepare says what the machine could not read or make, and needs a repository and a machine", async () => {
  resetCreation();
  let result: any = {ok: false, why: "/srv/x is not a Git repository."};
  const root = await newProject({prepareOptions: {pollMs: 1}, api: async (p) => {
    if (p === "/me/workers") return {items: [worker]};
    if (p.endsWith("/intakes")) return {id: "k", state: "waiting", result: null};
    return {id: "k", state: "done", result};
  }} as any);
  await button(root, "Prepare").click();
  expect(root.textContent).toContain("Enter the repository");
  input(root, "GitHub repository").value = "/srv/x";
  await button(root, "Prepare").click();
  expect(root.textContent).toContain("/srv/x is not a Git repository.");
  result = {ok: true, answer: {name: "x", description: "", base: null, note: "The description was not made: the agent answered no JSON object."}};
  await button(root, "Prepare").click();
  expect(input(root, "Project name").value).toBe("x");
  expect(root.textContent).toContain("The description was not made");
  // A machine that never answers: said in time, the buttons free again.
  resetCreation();
  const silent = await newProject({prepareOptions: {pollMs: 1, limitMs: 30}, api: async (p) => {
    if (p === "/me/workers") return {items: [worker]};
    if (p.endsWith("/intakes")) return {id: "k", state: "waiting", result: null};
    return {id: "k", state: "waiting", result: null};
  }} as any);
  input(silent, "GitHub repository").value = "/srv/x";
  await button(silent, "Prepare").click();
  expect(silent.textContent).toContain("The machine did not answer in time.");
  expect(button(silent, "Prepare").disabled).toBe(false);
  const none = await newProject({api: async () => ({items: []})});
  input(none, "GitHub repository").value = "/srv/x";
  await button(none, "Prepare").click();
  expect(none.textContent).toContain("No machine of yours is approved");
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
  // No machine: a project can still be made (without a repository); nothing is sent until Create.
  const root = await newProject({api: async () => ({items: []})});
  expect(button(root, "Create project").disabled).toBe(false); expect(input(root, "Template")).toBeUndefined();
  const denied = await machineSettings({api: async () => {throw {status: 403};}});
  expect(denied.textContent).toContain("Insufficient rights");
  const team = await projectTeamSettings({scope: "/projects/p", role: "member", api: async () => ({mode: "manual", roles: []})});
  expect(team.textContent).toContain("Manual team"); expect(button(team, "Adopt worker team")).toBeUndefined();
});
test("the team page says 'unavailable' and why beside a role the machine could not install, and nothing beside the others", async () => {
  const team = await projectTeamSettings({scope: "/projects/p", role: "member", api: async () => ({mode: "team", roles: [
    {role: "review", agent: "rev"}, {role: "build", agent: "bld", unavailable: "Existing policy differs from the recipe"}]})});
  const rows = (team as any).textContent as string;
  expect(rows).toContain("unavailable: Existing policy differs from the recipe");
  expect(rows.match(/unavailable/g)?.length).toBe(1);
});
test("the team page shows an unavailable chat role with the reason, and hides an available one", async () => {
  const page = async (chat: Record<string, string>) => ((await projectTeamSettings({scope: "/projects/p", role: "member", api: async () => ({mode: "team", roles: [
    {role: "review", agent: "rev"}, {role: "chat", agent: "cht", ...chat}]})})) as any).textContent as string;
  expect(await page({unavailable: "chat install failed"})).toContain("unavailable: chat install failed");
  expect(await page({})).not.toContain("unavailable");
});
test("the team page lists each missing machine setting with its effect and example, and nothing when none is missing", async () => {
  const page = async (extra: Record<string, unknown>) => await projectTeamSettings({scope: "/projects/p", role: "admin", api: async (p: string) =>
    p === "/me/workers" ? {items: []} : {mode: "team", roles: [{role: "review", agent: "rev"}], ...extra}});
  const missing = [
    {key: "rules_command", effect: "Rules entries named in a handoff are not read.", example: "rules_command = \"rules-tool --entry {entry}\""},
    {key: "end_of_run", effect: "Copies of finished Runs are not cleaned up.", example: "end_of_run = \"cleanup-tool {run}\""}];
  const root = await page({missing});
  const text = (root as any).textContent as string;
  for (const m of missing) { expect(text).toContain(m.key); expect(text).toContain(m.effect); }
  expect(all(root).filter(v => v.tagName === "code").map(v => v.textContent)).toEqual(missing.map(m => m.example));
  for (const none of [{}, {missing: []}]) {
    const quiet = await page(none);
    expect(all(quiet).some(v => v.tagName === "code")).toBe(false);
    expect((quiet as any).textContent).not.toContain("routing file");
  }
});
test("an unanswered project POST holds the page's reload until an answer settles it", async () => {
  resetForms(); let answer = false;
  const root = await newProject({api: async (p) => {
    if (p === "/me/workers") return {items: [worker]};
    if (p === "/projects") { if (!answer) throw new Error("offline"); return {id: "x", name: "demo"}; }
    return {};
  }});
  input(root, "Project name").value = "demo"; input(root, "GitHub repository").value = "/work/repo";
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
  input(root, "Project name").value = "demo"; input(root, "GitHub repository").value = "/work/repo";
  await button(root, "Create project").click();
  // The person goes to the board: the form is gone, the hold is not.
  visit.abort();
  expect(pending().blockers.join(" ")).toContain("Project demo was created");
  const again = await newProject({api, signal: new AbortController().signal} as any);
  expect(input(again, "Project name").value).toBe("demo");
  expect(input(again, "Project name").disabled).toBe(true);
  fail = false; await button(again, "Retry worker setup").click();
  expect(calls.filter(([p]) => p === "/projects").length).toBe(1);
  expect(calls.at(-1)).toMatchObject(["/projects/demo/worker-team", {method: "PUT", body: {worker_id: "w/1"}}]);
  expect(calls.at(-1)[1].body.template).toBeUndefined();
  expect(pending().blockers).toEqual([]);
});
const GH = "https://github.com/a/web-shop";
const github = (answer: any, hold?: () => Promise<void>) => {
  const calls: any[] = [];
  const api = async (p: string, o: any = {}) => {
    calls.push([p, o]);
    if (p === "/me/workers") return {items: [worker]};
    if (p === "/me/workers/w%2F1/intakes") return {id: "k1", state: "waiting", result: null};
    if (p === "/me/workers/w%2F1/intakes/k1") { await hold?.(); return {id: "k1", state: "done", result: {ok: true, answer}}; }
    if (p === "/projects") return {id: "pid", name: "web-shop"};
    return {};
  };
  return {calls, api};
};
const base = {name: "Web Shop", description: "A shop.", base: "main", note: null};
test("GitHub: Prepare fills the folder (a clone found or one to clone into) and the suggested landing mode", async () => {
  resetCreation();
  const found = github({...base, folder: "/srv/o/Documents/workspace/web-shop", clone: "existing", landing: {mode: "pr_green", reason: "main requires checks"}});
  const root = await newProject({prepareOptions: {pollMs: 1}, api: found.api} as any);
  expect(input(root, "Landing mode").value).toBe("direct");
  input(root, "GitHub repository").value = GH;
  await button(root, "Prepare").click();
  expect(input(root, "Folder on the machine").value).toBe("/srv/o/Documents/workspace/web-shop");
  expect(root.textContent).toContain("Found an existing clone");
  expect(input(root, "Landing mode").value).toBe("pr_green");
  expect(root.textContent).toContain("main requires checks");
  resetCreation();
  const none = github({...base, folder: "/srv/o/Documents/workspace/web-shop", clone: "will_clone", landing: {mode: "direct", reason: "no rules"}});
  const second = await newProject({prepareOptions: {pollMs: 1}, api: none.api} as any);
  input(second, "GitHub repository").value = GH;
  await button(second, "Prepare").click();
  expect(second.textContent).toContain("No clone found");
  expect(second.textContent).toContain("clones the repository there");
  // Both stay editable.
  expect(input(second, "Folder on the machine").disabled).toBe(false);
});
test("GitHub: what the owner changed while Prepare read is not overwritten", async () => {
  resetCreation();
  let root: any;
  const r = github({...base, folder: "/srv/found", clone: "existing", landing: {mode: "pr_green", reason: "checks"}}, async () => {
    input(root, "Folder on the machine").value = "/mine"; input(root, "Landing mode").value = "branch";
  });
  root = await newProject({prepareOptions: {pollMs: 1}, api: r.api} as any);
  input(root, "GitHub repository").value = GH;
  await button(root, "Prepare").click();
  expect(input(root, "Folder on the machine").value).toBe("/mine");
  expect(input(root, "Landing mode").value).toBe("branch");
});
test("GitHub: Create sends the link, folder and landing mode; a local path sends none of them", async () => {
  resetCreation();
  const r = github(base);
  const root = await newProject({api: r.api} as any);
  input(root, "Project name").value = "Web shop"; input(root, "GitHub repository").value = GH;
  input(root, "Folder on the machine").value = "~/Documents/workspace/web-shop"; input(root, "Landing mode").value = "pr_person";
  await button(root, "Create project").click();
  expect(r.calls.at(-1)).toMatchObject(["/projects/web-shop/worker-team", {method: "PUT", body: {repo: {
    name: "work", url: GH, base: "main", github: GH, folder: "~/Documents/workspace/web-shop", landing: "pr_person"}}}]);
  resetCreation();
  const l = github(base);
  const local = await newProject({api: l.api} as any);
  input(local, "Project name").value = "Web shop"; input(local, "GitHub repository").value = "/work/repo";
  input(local, "Folder on the machine").value = "/ignored"; input(local, "Landing mode").value = "branch";
  await button(local, "Create project").click();
  expect(l.calls.at(-1)[1].body.repo).toEqual({name: "work", url: "/work/repo", base: "main"});
  resetCreation();
  const o = github(base);
  const other = await newProject({api: o.api} as any);
  input(other, "Project name").value = "Web shop"; input(other, "GitHub repository").value = "https://gitlab.com/a/b";
  await button(other, "Create project").click();
  expect(o.calls.at(-1)[1].body.repo).toEqual({name: "work", url: "https://gitlab.com/a/b", base: "main"});
});
test("GitHub: the folder and the landing mode are kept in the draft and come back", async () => {
  resetForms(); resetCreation();
  const visit = new AbortController();
  const root = await newProject({api: github(base).api, signal: visit.signal} as any);
  input(root, "GitHub repository").value = GH;
  input(root, "Folder on the machine").value = "/srv/o/work/shop"; input(root, "Landing mode").value = "pr_green";
  visit.abort();
  const again = await newProject({api: github(base).api, signal: new AbortController().signal} as any);
  expect(input(again, "GitHub repository").value).toBe(GH);
  expect(input(again, "Folder on the machine").value).toBe("/srv/o/work/shop");
  expect(input(again, "Landing mode").value).toBe("pr_green");
});
