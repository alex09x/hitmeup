/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// GitHub projects on the web board: the repository settings, the landing mode
// at acceptance, and what a Ticket shows of its landing on GitHub.

import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom";

const {repoLinks, linkBody} = await import("../assets/work/repo-link.mjs");
const {githubPanel, githubLines, LANDING_MODES} = await import("../assets/work/landing.mjs");
const {decisionPanel} = await import("../assets/work/decision.mjs");

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const PR = "https://github.com/acme/web/pull/7";
const BRANCH = "https://github.com/acme/web/tree/hitmeup/site-1";
const tick = () => new Promise((r) => setTimeout(r, 0));

function settingsCtx(role: string, items: object[]) {
  const calls: {path: string; init?: any}[] = [];
  const ctx = {
    role, project: "site", scope: "/projects/site", signal: new AbortController().signal,
    api: async (path: string, init?: any) => { calls.push({path, init}); return init?.method === "PUT" ? {} : {items}; },
    refresh: async () => {},
  };
  return {ctx, calls};
}

test("project settings show the GitHub link, folder and mode, and an admin saves a new link", async () => {
  const {ctx, calls} = settingsCtx("admin", [
    {name: "work", url: "/x", base: "main", github: "https://github.com/acme/web", folder: "/Users/a/web", landing: "pr_green"},
  ]);
  const root = await repoLinks(ctx);
  const text = root.textContent;
  expect(text).toContain("https://github.com/acme/web");
  expect(text).toContain("/Users/a/web");
  expect(text).toContain("PR, land on green checks");
  const [github, folder] = root.querySelectorAll("input");
  expect(github.value).toBe("https://github.com/acme/web");
  github.value = "https://github.com/acme/other";
  folder.value = "/Users/a/other";
  const mode = root.querySelector("select");
  expect(mode.value).toBe("pr_green");
  mode.value = "pr_person";
  root.querySelector("button").click();
  await tick();
  const put = calls.find((c) => c.init?.method === "PUT")!;
  expect(put.path).toBe("/projects/site/repos/work/link");
  expect(put.init.body).toEqual({github: "https://github.com/acme/other", folder: "/Users/a/other", landing: "pr_person",
    issues_intake: false, trusted_authors: null, issues_auto: false});
});

test("the issue settings are shown and saved, and a refused save shows its error", async () => {
  const {ctx, calls} = settingsCtx("owner", [
    {name: "work", url: "/x", base: "main", github: "https://github.com/acme/web", landing: "direct",
      issues_intake: true, trusted_authors: ["acme", "bo"], issues_auto: false},
  ]);
  const root = await repoLinks(ctx);
  expect(root.textContent).toContain("taken as Requests");
  expect(root.textContent).toContain("trusted authors: acme, bo");
  const [, , trusted] = root.querySelectorAll("input").filter((i: any) => i.type !== "checkbox");
  expect(trusted.value).toBe("acme, bo");
  const [intake, auto] = root.querySelectorAll("input").filter((i: any) => i.type === "checkbox");
  expect(intake.checked).toBe(true);
  expect(auto.checked).toBe(false);
  trusted.value = "acme  Cy,dee";
  auto.checked = true;
  root.querySelector("button").click();
  await tick();
  const put = calls.find((c) => c.init?.method === "PUT")!;
  expect(put.init.body).toMatchObject({issues_intake: true, trusted_authors: ["acme", "Cy", "dee"], issues_auto: true});
  // The server's refusal is shown beside the form.
  const refused = {...ctx, api: async (_: string, init?: any) => {
    if (init?.method === "PUT") throw new Error("Trusted authors are GitHub logins.");
    return {items: [{name: "work", url: "/x", base: "main", landing: "direct"}]};
  }};
  const bad = await repoLinks(refused);
  bad.querySelector("button").click();
  await tick();
  expect(bad.textContent).toContain("Trusted authors are GitHub logins.");
});

test("owner/name is sent as typed and the server's short message shows at the form", async () => {
  expect(linkBody(" acme/web ", "", "direct").github).toBe("acme/web");
  const msg = "Enter a GitHub repository as owner/name or as https://github.com/<owner>/<name>. (field `github`)";
  const refused = {role: "owner", project: "site", scope: "/projects/site", signal: new AbortController().signal,
    refresh: async () => {},
    api: async (_: string, init?: any) => {
      if (init?.method === "PUT") { if (init.body.github === "acme/web") return {}; throw new Error(msg); }
      return {items: [{name: "work", url: "/x", base: "main", landing: "direct"}]};
    }};
  const root = await repoLinks(refused);
  const [github] = root.querySelectorAll("input");
  github.value = "nonsense";
  root.querySelector("button").click();
  await tick();
  expect(root.textContent).toContain(msg);
  expect(root.textContent).not.toContain("deserialize");
  github.value = "acme/web";
  root.querySelector("button").click();
  await tick();
  expect(root.textContent).toContain("Repository settings saved.");
});

test("an empty field clears the link or the folder", () => {
  expect(linkBody(" ", "", "direct")).toEqual({github: null, folder: null, landing: "direct"});
});

test("a project without a GitHub link: an admin can switch it, others see nothing new", async () => {
  const repo = {name: "work", url: "/x", base: "main"};
  const admin = await repoLinks(settingsCtx("admin", [repo]).ctx);
  expect(admin.textContent).toContain("not linked");
  expect(admin.querySelector("select").value).toBe("direct");
  const member = await repoLinks(settingsCtx("member", [repo]).ctx);
  expect(member.children.length).toBe(0);
});

function panel(t: object, link: object | null) {
  const sends: {path: string; body: any}[] = [];
  const buttons: {label: string; path: string; body: any}[] = [];
  const boxEl = document.createElement("div"), side = document.createElement("aside");
  const add = (label: string, path: string, body: any) => { buttons.push({label, path, body}); boxEl.append(document.createElement("button")); };
  const act = {box: boxEl, note: document.createElement("div"), add, withNote: add,
    send: async (path: string, body: any) => { sends.push({path, body}); }};
  decisionPanel({}, t, null, act, side, link ? {link, path: "/p/requests/site/tickets/1"} : {});
  return {sends, buttons, boxEl, side};
}

test("accepting offers the four modes preset to the project's mode and sends the chosen one", () => {
  const r = panel({state: "review", actions: {accept: true}}, {github: "https://github.com/acme/web", landing: "pr_green"});
  const select = r.boxEl.querySelector("select");
  expect([...select.children].map((o: any) => o.value)).toEqual(LANDING_MODES.map(([m]: string[]) => m));
  expect(select.value).toBe("pr_green");
  select.value = "branch";
  r.boxEl.querySelector("button").click();
  expect(r.sends).toEqual([{path: "/p/requests/site/tickets/1/move", body: {to: "accepted", landing: "branch"}}]);
});

test("accepting with the preset mode sends the project's mode", () => {
  const r = panel({state: "review", actions: {accept: true}}, {github: "https://github.com/acme/web", landing: "pr_person"});
  r.boxEl.querySelector("button").click();
  expect(r.sends[0].body).toEqual({to: "accepted", landing: "pr_person"});
});

test("a project without a GitHub link accepts as before", () => {
  const r = panel({state: "review", actions: {accept: true}}, {landing: "direct"});
  expect(r.boxEl.querySelector("select")).toBeNull();
  expect(r.buttons).toEqual([{label: "Accept manual Ticket", path: "/move", body: {to: "accepted"}}]);
  const none = panel({state: "review", actions: {accept: true}}, null);
  expect(none.buttons.map((b) => b.body)).toEqual([{to: "accepted"}]);
});

test("a Ticket waiting on GitHub says what it waits for, with the PR link", () => {
  const base = {state: "waiting", pr_number: 7, pr_url: PR, branch: "hitmeup/site-1", branch_url: BRANCH, why: null, folder_note: null};
  const checks = githubPanel({github: {...base, landing: "pr_green"}})!;
  expect(checks.textContent).toContain("Waiting for the GitHub checks on pull request #7");
  const link = checks.querySelector("a");
  expect(link.href).toBe(PR);
  const person = githubPanel({github: {...base, landing: "pr_person"}})!;
  expect(person.textContent).toContain("Waiting for a person to merge pull request #7 on GitHub.");
  expect(person.querySelector("a").href).toBe(PR);
});

test("a branch-only Ticket shows the branch link, and the folder note is on the Ticket", () => {
  const g = {state: "branch", pr_number: null, pr_url: null, branch: "hitmeup/site-1", branch_url: BRANCH, why: null,
    folder_note: "The folder has uncommitted changes, so its base branch was left as it is.", landing: "branch"};
  const p = githubPanel({github: g})!;
  expect(p.querySelector("a").href).toBe(BRANCH);
  expect(p.textContent).toContain("no pull request was opened");
  expect(p.textContent).toContain("uncommitted changes");
  // The note alone, with no PR or branch, is still shown.
  const only = githubLines({github: {state: null, folder_note: "left alone"}});
  expect(only.map((l: any) => l.text)).toEqual(["Working folder: left alone"]);
});

test("a returned landing tells the reason; no GitHub landing shows nothing", () => {
  const closed = githubPanel({github: {state: "closed", pr_number: 7, pr_url: PR, why: "Closed by a person."}})!;
  expect(closed.textContent).toContain("was closed without a merge. Closed by a person.");
  expect(githubPanel({})).toBeNull();
  // A link that is not https is not shown as a link.
  const odd = githubPanel({github: {state: "waiting", pr_number: 1, pr_url: "javascript:alert(1)", landing: "pr_person"}})!;
  expect(odd.querySelector("a")).toBeNull();
});
