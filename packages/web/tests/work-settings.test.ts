/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Work settings screens: the source of each row, saving an override, reset to
// the global value, and the global defaults editor for the server's owner.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {installDom} from "./fake-dom.ts";
import {route, link} from "../assets/work/data.mjs";
const {workSettings, globalDefaults} = await import("../assets/work/work-settings.ts");

let page: ReturnType<typeof installDom>;
beforeEach(() => { page = installDom(); });
afterEach(() => page.restore());
const all = (n: any): any[] => [n, ...n.descendants()];
const row = (n: any, key: string) => all(n).find(v => v.dataset.key === "setting:" + key);
const button = (n: any, text: string) => all(n).find(v => v.tagName === "BUTTON" && v.textContent === text);
const field = (n: any, label: string) => all(n).find(v => v.getAttribute("aria-label") === label);
const source = (n: any, key: string) => all(row(n, key)).find(v => v.dataset.source)?.dataset.source;

/** A server of the two layers: a global value per key, and the project's overrides. */
function server(may: boolean) {
  const global: Record<string, any> = {grouping: true, group_max_issues: 5, ticket_test_scope: "affected"};
  const over: Record<string, any> = {group_max_issues: 2};
  const calls: any[] = [];
  const project = () => ({may_edit: may, items: Object.keys(global).map(key => ({key,
    value: key in over ? over[key] : global[key], source: key in over ? "project" : "global", global: global[key]}))});
  const globals = () => ({may_edit: may, items: Object.keys(global).map(key => ({key, value: global[key], default: key === "group_max_issues" ? 5 : global[key], set: key === "grouping"}))});
  const api = async (path: string, o: any = {}) => {
    calls.push([path, o.method || "GET", o.body]);
    const key = path.split("/settings/")[1];
    if (path.startsWith("/projects/p")) {
      if (o.method === "PUT") over[key] = o.body.value;
      if (o.method === "DELETE") delete over[key];
      return project();
    }
    if (o.method === "PUT") global[key] = o.body.value;
    return globals();
  };
  return {api, calls, over, global};
}

test("every row shows the effective value and whether it is global or the project's", async () => {
  const s = server(true);
  const root = await workSettings({api: s.api, scope: "/projects/p"});
  expect(s.calls[0][0]).toBe("/projects/p/settings");
  expect(source(root, "group_max_issues")).toBe("project");
  expect(source(root, "grouping")).toBe("global");
  expect((field(root, "Most issues in a group") as any).value).toBe("2");
  expect((field(root, "Ticket test scope") as any).value).toBe("affected");
  expect(button(row(root, "grouping"), "Reset to global")).toBeUndefined();
  expect(button(row(root, "group_max_issues"), "Reset to global")).toBeTruthy();
});

test("saving a row stores a project override and its source becomes project", async () => {
  const s = server(true);
  const root = await workSettings({api: s.api, scope: "/projects/p"});
  (field(root, "Ticket test scope") as any).value = "full";
  await (button(row(root, "ticket_test_scope"), "Save") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/projects/p/settings/ticket_test_scope", "PUT", {value: "full"}]);
  expect(s.over.ticket_test_scope).toBe("full");
  expect(source(root, "ticket_test_scope")).toBe("project");
  expect((field(root, "Ticket test scope") as any).value).toBe("full");
});

test("a boolean row is sent as a boolean and a number row as a whole number", async () => {
  const s = server(true);
  const root = await workSettings({api: s.api, scope: "/projects/p"});
  (field(root, "Group issues") as any).value = "false";
  await (button(row(root, "grouping"), "Save") as any).dispatch("click");
  expect(s.calls.at(-1)[2]).toEqual({value: false});
  (field(root, "Most issues in a group") as any).value = "2.5";
  const n = s.calls.length;
  await (button(row(root, "group_max_issues"), "Save") as any).dispatch("click");
  expect(s.calls.length).toBe(n);
  expect(row(root, "group_max_issues").textContent).toContain("whole number");
});

test("reset returns the row to the global value and its source to global", async () => {
  const s = server(true);
  const root = await workSettings({api: s.api, scope: "/projects/p"});
  await (button(row(root, "group_max_issues"), "Reset to global") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/projects/p/settings/group_max_issues", "DELETE", undefined]);
  expect(source(root, "group_max_issues")).toBe("global");
  expect((field(root, "Most issues in a group") as any).value).toBe("5");
});

test("a person without the right reads the project rows and has no controls", async () => {
  const root = await workSettings({api: server(false).api, scope: "/projects/p"});
  expect(source(root, "group_max_issues")).toBe("project");
  expect(row(root, "group_max_issues").textContent).toContain("2");
  expect(all(root).some(v => ["BUTTON", "INPUT", "SELECT"].includes(v.tagName))).toBe(false);
  expect(root.textContent).toContain("Only an owner or an admin");
});

test("the server's owner edits the global defaults and resets one to the built-in default", async () => {
  const s = server(true);
  const root = await globalDefaults({api: s.api});
  expect(s.calls[0][0]).toBe("/settings");
  expect(source(root, "grouping")).toBe("server");
  expect(source(root, "group_max_issues")).toBe("built-in");
  (field(root, "Most issues in a group") as any).value = "4";
  await (button(row(root, "group_max_issues"), "Save") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/settings/group_max_issues", "PUT", {value: 4}]);
  expect(s.global.group_max_issues).toBe(4);
  expect(button(row(root, "grouping"), "Reset to default")).toBeTruthy();
});

test("a person who is not the owner sees the global defaults read-only", async () => {
  const root = await globalDefaults({api: server(false).api});
  expect(row(root, "group_max_issues").textContent).toContain("5");
  expect(all(root).some(v => ["BUTTON", "INPUT", "SELECT"].includes(v.tagName))).toBe(false);
  expect(root.textContent).toContain("Only the server's owner");
});

test("a refused save shows the server's text and keeps the row", async () => {
  const api = async (_p: string, o: any = {}) => {
    if (o.method) throw Object.assign(new Error("`group_max_issues`: too big."), {status: 400});
    return {may_edit: true, items: [{key: "group_max_issues", value: 5, source: "global", global: 5}]};
  };
  const root = await workSettings({api, scope: "/projects/p"});
  (field(root, "Most issues in a group") as any).value = "99";
  await (button(root, "Save") as any).dispatch("click");
  expect(root.textContent).toContain("too big");
  expect(source(root, "group_max_issues")).toBe("global");
});

test("main_check is listed with its fields, saves a valid check and refuses an invalid one", async () => {
  const calls: any[] = [];
  const api = async (_p: string, o: any = {}) => {
    calls.push([o.method || "GET", o.body]);
    if (o.method === "PUT" && o.body.value.timeout_s < 10) throw new Error("`main_check`: timeout_s is too small.");
    const value = o.method === "PUT" ? o.body.value : null;
    return {may_edit: true, items: [{key: "main_check", value, source: value ? "project" : "global", global: null}]};
  };
  const root = await workSettings({api, scope: "/projects/p"});
  expect(row(root, "main_check").textContent).toContain("Main check");
  for (const f of ["command", "profile", "least minutes between runs", "time limit in seconds", "also with GitHub CI", "repository"])
    expect(field(root, "Main check: " + f)).toBeTruthy();
  const put = () => (button(row(root, "main_check"), "Save") as any).dispatch("click");
  // An empty command is refused before anything is sent.
  await put();
  expect(calls.length).toBe(1);
  expect(root.textContent).toContain("Enter the check command");
  (field(root, "Main check: command") as any).value = "bun\nrun\ncheck";
  (field(root, "Main check: profile") as any).value = "check";
  (field(root, "Main check: least minutes between runs") as any).value = "20";
  (field(root, "Main check: time limit in seconds") as any).value = "5";
  await put();
  expect(calls.at(-1)).toEqual(["PUT", {value: {argv: ["bun", "run", "check"], profile: "check", min_interval_minutes: 20, timeout_s: 5, also_with_github: false}}]);
  expect(root.textContent).toContain("too small");
  expect(source(root, "main_check")).toBe("global");
  (field(root, "Main check: time limit in seconds") as any).value = "600";
  (field(root, "Main check: repository") as any).value = "o/r";
  await put();
  expect(calls.at(-1)![1].value).toMatchObject({timeout_s: 600, repo: "o/r"});
  expect(source(root, "main_check")).toBe("project");
  expect((field(root, "Main check: command") as any).value).toBe("bun\nrun\ncheck");
});

test("both screens have their addresses", () => {
  expect(link({view: "settings", project: "p", tab: "work"})).toBe("/app/p/p/settings/work");
  expect(route("/app/p/p/settings/work")).toEqual({view: "settings", project: "p", tab: "work"});
  expect(link({view: "settings", tab: "defaults"})).toBe("/app/settings");
  expect(route("/app/settings")).toEqual({view: "settings", tab: "defaults"});
  expect(route("/app/account/defaults")).toEqual({view: "settings", tab: "defaults"});
});

const tagOf = (n: any, key: string) => all(row(n, key)).find(v => v.dataset.source);

test("a global row on the Work tab links to that row on the global page; a project row has no link", async () => {
  const root = await workSettings({api: server(true).api, scope: "/projects/p"});
  const href = tagOf(root, "grouping").href;
  expect(tagOf(root, "grouping").tagName).toBe("A");
  expect(href).toBe("/app/settings#setting:grouping");
  expect(route(href.split("#")[0])).toEqual({view: "settings", tab: "defaults"});
  expect(tagOf(root, "group_max_issues").tagName).toBe("SPAN");
  expect(all(row(root, "group_max_issues")).some(v => v.tagName === "A")).toBe(false);
});

test("an owner's save on the global page is read by a project without its own value only", async () => {
  const s = server(true);
  const globalPage = await globalDefaults({api: s.api});
  (field(globalPage, "Ticket test scope") as any).value = "full";
  await (button(row(globalPage, "ticket_test_scope"), "Save") as any).dispatch("click");
  (field(globalPage, "Most issues in a group") as any).value = "9";
  await (button(row(globalPage, "group_max_issues"), "Save") as any).dispatch("click");
  const project = await workSettings({api: s.api, scope: "/projects/p"});
  expect(source(project, "ticket_test_scope")).toBe("global");
  expect((field(project, "Ticket test scope") as any).value).toBe("full");
  expect(source(project, "group_max_issues")).toBe("project");
  expect((field(project, "Most issues in a group") as any).value).toBe("2");
});

test("a person who is not the owner sees every global row without Save", async () => {
  const root = await globalDefaults({api: server(false).api});
  for (const key of ["grouping", "group_max_issues", "ticket_test_scope"]) expect(row(root, key)).toBeTruthy();
  expect(all(root).some(v => v.tagName === "BUTTON")).toBe(false);
});
