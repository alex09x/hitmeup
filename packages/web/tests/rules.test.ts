/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Project settings › Rules: what a project with and without rules shows, who
// edits, how a key opens, and what a refused save leaves.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {installDom} from "./fake-dom.ts";
import {cleanDrafts} from "./clean-drafts.ts";
import {route, link} from "../assets/work/data.mjs";
const {rulesSettings} = await import("../assets/work/rules.ts");
const {holdsDraft} = await import("../assets/work/form-drafts.ts");

let page: ReturnType<typeof installDom>;
beforeEach(() => { cleanDrafts(); page = installDom(); });
afterEach(() => page.restore());
const all = (n: any): any[] => [n, ...n.descendants()];
const byLabel = (n: any, label: string) => all(n).find(v => v.getAttribute("aria-label") === label);
const button = (n: any, text: string) => all(n).find(v => v.tagName === "BUTTON" && v.textContent === text);
const keyed = (n: any, key: string) => all(n).find(v => v.dataset.key === key);

const rev = (revision: number, text: string, keys: string[], author = "alex") =>
  ({revision, author, at: "2026-12-08T10:00:00Z", text, keys});
const saved = rev(2, "Run bun test.", ["release-runbook", "deploy-notes"]);
function server(current: any, revisions: any[], onPut?: (body: any) => any) {
  const calls: any[] = [];
  const api = async (path: string, o: any = {}) => {
    calls.push([path, o]);
    if (o.method === "PUT") return onPut ? onPut(o.body) : {};
    return path.endsWith("/revisions") ? {current: revisions[0] ?? null, revisions} : current;
  };
  return {api, calls};
}
const none = {revision: 0, text: "", keys: [], author: null, at: null};

test("a project with rules shows the text, the named keys and the revisions with who and when", async () => {
  const s = server(saved, [saved, rev(1, "Old.", [], "sam")]);
  const root = await rulesSettings({api: s.api, scope: "/projects/p", role: "owner"});
  expect((byLabel(root, "Rules") as any).value).toBe("Run bun test.");
  expect((byLabel(root, "Entry keys") as any).value).toBe("release-runbook deploy-notes");
  expect(keyed(root, "rules-key:release-runbook")).toBeTruthy();
  expect(keyed(root, "rules-key:deploy-notes")).toBeTruthy();
  const list = keyed(root, "rules-revisions").textContent;
  expect(list).toContain("Revision 2 (current) · alex"); expect(list).toContain("Revision 1 · sam");
  expect(s.calls.map(c => c[0])).toEqual(["/projects/p/rules", "/projects/p/rules/revisions"]);
});

test("a project without rules shows an empty editor and no revisions", async () => {
  const root = await rulesSettings({api: server(none, []).api, scope: "/projects/p", role: "admin"});
  expect((byLabel(root, "Rules") as any).value).toBe("");
  expect((byLabel(root, "Entry keys") as any).value).toBe("");
  expect(root.textContent).toContain("No rules saved yet");
  expect(keyed(root, "rules-revisions").textContent).toBe("No revisions yet.");
  expect(button(root, "Save rules")).toBeTruthy();
});

test("a member reads the rules and has no edit controls", async () => {
  const root = await rulesSettings({api: server(saved, [saved]).api, scope: "/projects/p", role: "member"});
  expect(root.textContent).toContain("Run bun test.");
  expect(byLabel(root, "Rules")).toBeUndefined(); expect(byLabel(root, "Entry keys")).toBeUndefined();
  expect(button(root, "Save rules")).toBeUndefined();
  expect(keyed(root, "rules-key:release-runbook")).toBeTruthy();
});

test("a key opens to say the machine's rules source reads it and the machine fetches it fresh before each Run", async () => {
  // Even if a server sent fetched text, the page does not show it.
  const odd = {...saved, entries: [{key: "release-runbook", status: "found", text: "Step 1: tag."}]};
  const open = await rulesSettings({api: server(odd, [saved]).api, scope: "/projects/p", role: "member"});
  for (const key of saved.keys) {
    const t = keyed(open, "rules-key:" + key).textContent;
    expect(t).toContain("The knowledge-base entry is read on the machine by its configured rules source.");
    expect(t).not.toContain(" get " + key);
    expect(t).not.toContain("Read it with");
    expect(t).toContain("fetches it fresh before each Run");
  }
  expect(open.textContent).not.toContain("Step 1: tag.");
  expect(open.textContent).not.toContain("Not fetched yet");
});

test("an owner saves the text and keys against the revision seen, and the page refreshes", async () => {
  let refreshed = 0;
  const s = server(saved, [saved], () => ({revision: 3}));
  const root = await rulesSettings({api: s.api, scope: "/projects/p", role: "owner", refresh: async () => { refreshed++; }});
  page.body.append(root);
  (byLabel(root, "Rules") as any).value = "New text.";
  expect(holdsDraft(root)).toBe(true);
  (byLabel(root, "Entry keys") as any).value = "a-key, b-key\nc-key";
  await (button(root, "Save rules") as any).dispatch("click");
  const put = s.calls.find(c => c[1].method === "PUT")!;
  expect(put[0]).toBe("/projects/p/rules");
  expect(put[1].body).toEqual({base: 2, text: "New text.", keys: ["a-key", "b-key", "c-key"]});
  expect(root.textContent).toContain("saved as revision 3");
  expect(refreshed).toBe(1);
  expect(holdsDraft(root)).toBe(false);
});

test("text typed while a save is under way stays a draft over the new revision", async () => {
  let typeMore = () => {};
  const s = server(saved, [saved], () => { typeMore(); return {revision: 3}; });
  const root = await rulesSettings({api: s.api, scope: "/projects/p", role: "owner", refresh: async () => {}});
  page.body.append(root);
  const field = byLabel(root, "Rules") as any;
  field.value = "Sent text.";
  typeMore = () => { field.value = "Sent text. And more."; };
  (button(root, "Save rules") as any).dispatch("click");
  await new Promise(r => setTimeout(r, 5));
  expect(field.value).toBe("Sent text. And more.");
  expect(holdsDraft(root)).toBe(true);
  typeMore = () => {};
  (button(root, "Save rules") as any).dispatch("click");
  await new Promise(r => setTimeout(r, 5));
  const puts = s.calls.filter(c => c[1].method === "PUT");
  expect(puts[0][1].body.text).toBe("Sent text.");
  expect(puts[1][1].body).toEqual({base: 3, text: "Sent text. And more.", keys: ["release-runbook", "deploy-notes"]});
  expect(holdsDraft(root)).toBe(false);
});

test("a rejected save shows the server's text and keeps the draft", async () => {
  const s = server(saved, [saved], () => { throw Object.assign(new Error("Rules changed since you opened them."), {status: 409}); });
  const root = await rulesSettings({api: s.api, scope: "/projects/p", role: "owner", refresh: async () => { throw Error("no refresh"); }});
  page.body.append(root);
  (byLabel(root, "Rules") as any).value = "My careful draft.";
  await (button(root, "Save rules") as any).dispatch("click");
  expect(root.textContent).toContain("Rules changed since you opened them.");
  expect((byLabel(root, "Rules") as any).value).toBe("My careful draft.");
  expect((button(root, "Save rules") as any).disabled).toBe(false);
  expect(holdsDraft(root)).toBe(true);
});

test("the Rules tab has its own address", () => {
  expect(link({view: "settings", project: "p", tab: "rules"})).toBe("/app/p/p/settings/rules");
  expect(route("/app/p/p/settings/rules")).toEqual({view: "settings", project: "p", tab: "rules"});
});
