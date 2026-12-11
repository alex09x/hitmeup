/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Project settings show whether the project is paused, when and by whom, and
// give an owner or an admin the controls to pause and resume it.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {installDom} from "./fake-dom.ts";
const {workSettings} = await import("../assets/work/work-settings.ts");

let page: ReturnType<typeof installDom>;
beforeEach(() => { page = installDom(); });
afterEach(() => page.restore());
const all = (n: any): any[] => [n, ...n.descendants()];
const box = (n: any) => all(n).find(v => v.dataset.key === "project-pause");
const button = (n: any, text: string) => all(n).find(v => v.tagName === "BUTTON" && v.textContent === text);
const AT = Date.UTC(2026, 11, 10, 14, 30);
/** Click, then let the POST and the re-read of the settings finish. */
const click = async (node: any) => { await node.dispatch("click"); await new Promise(r => setTimeout(r, 0)); };

/** A server that keeps the pause the way the real one does: the first pause stays. */
function server(may: boolean, start: any = null) {
  let pause = start;
  const calls: string[] = [];
  const api = async (path: string, o: any = {}) => {
    calls.push((o.method || "GET") + " " + path);
    if (o.method === "POST") {
      if (path.endsWith("/pause") && pause === null) pause = {paused_at: AT, paused_by: "p_mina", paused_by_name: "mina"};
      if (path.endsWith("/resume")) pause = null;
      return {pause};
    }
    return {may_edit: may, items: [], pause};
  };
  return {api, calls};
}

test("the settings say the project runs and offer to pause it", async () => {
  const root = await workSettings({api: server(true).api, scope: "/projects/fern"});
  expect(box(root).textContent).toContain("Running");
  expect(button(root, "Pause project")).toBeTruthy();
  expect(button(root, "Resume project")).toBeUndefined();
});

test("an authorized user pauses the project and the settings show the time and actor", async () => {
  const s = server(true);
  const root = await workSettings({api: s.api, scope: "/projects/fern"});
  await click(button(root, "Pause project"));
  expect(s.calls).toContain("POST /projects/fern/pause");
  expect(box(root).textContent).toContain("Paused");
  expect(box(root).textContent).toContain(new Date(AT).toLocaleString());
  expect(box(root).textContent).toContain("by mina");
  expect(button(root, "Pause project")).toBeUndefined();
  expect(button(root, "Resume project")).toBeTruthy();
});

test("an authorized user resumes the project", async () => {
  const s = server(true, {paused_at: AT, paused_by: "p_mina", paused_by_name: "mina"});
  const root = await workSettings({api: s.api, scope: "/projects/fern"});
  expect(box(root).textContent).toContain("by mina");
  await click(button(root, "Resume project"));
  expect(s.calls).toContain("POST /projects/fern/resume");
  expect(box(root).textContent).toContain("Running");
  expect(box(root).textContent).not.toContain("by mina");
  expect(button(root, "Pause project")).toBeTruthy();
});

test("a person without the right sees the pause but has no control", async () => {
  const root = await workSettings({api: server(false, {paused_at: AT, paused_by: "p_mina", paused_by_name: "mina"}).api, scope: "/projects/fern"});
  expect(box(root).textContent).toContain("Paused");
  expect(box(root).textContent).toContain("by mina");
  expect(all(box(root)).some(v => v.tagName === "BUTTON")).toBe(false);
});

test("a refused pause shows the server's text and keeps the state", async () => {
  const api = async (_p: string, o: any = {}) => {
    if (o.method === "POST") throw Object.assign(new Error("Only an owner or an admin may do this."), {status: 403});
    return {may_edit: true, items: [], pause: null};
  };
  const root = await workSettings({api, scope: "/projects/fern"});
  await click(button(root, "Pause project"));
  expect(box(root).textContent).toContain("Insufficient rights");
  expect(box(root).textContent).toContain("Running");
});
