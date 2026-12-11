/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The lead settings sit with the other work settings: shown and saved.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {installDom} from "./fake-dom.ts";
const {workSettings} = await import("../assets/work/work-settings.ts");

let page: ReturnType<typeof installDom>;
beforeEach(() => { page = installDom(); });
afterEach(() => page.restore());
const all = (n: any): any[] => [n, ...n.descendants()];
const row = (n: any, key: string) => all(n).find(v => v.dataset.key === "setting:" + key);
const button = (n: any, text: string) => all(n).find(v => v.tagName === "BUTTON" && v.textContent === text);
const field = (n: any, label: string) => all(n).find(v => v.getAttribute("aria-label") === label);

function server() {
  const values: Record<string, any> = {lead_rounds_max: 2, lead_model: ""};
  const calls: any[] = [];
  const view = () => ({may_edit: true, items: Object.keys(values).map(key => ({key, value: values[key], source: "global", global: values[key]}))});
  const api = async (path: string, o: any = {}) => {
    calls.push([path, o.method || "GET", o.body]);
    if (o.method === "PUT") values[path.split("/settings/")[1]] = o.body.value;
    return view();
  };
  return {api, calls, values};
}

test("lead_rounds_max and lead_model are listed with their labels", async () => {
  const root = await workSettings({api: server().api, scope: "/projects/p"} as any);
  expect(row(root, "lead_rounds_max").textContent).toContain("Lead rounds per Ticket");
  expect(row(root, "lead_model").textContent).toContain("Lead agent model");
  expect((field(root, "Lead rounds per Ticket") as any).value).toBe("2");
});

test("lead_rounds_max saves as a whole number and lead_model as text", async () => {
  const s = server();
  const root = await workSettings({api: s.api, scope: "/projects/p"} as any);
  (field(root, "Lead rounds per Ticket") as any).value = "4";
  await (button(row(root, "lead_rounds_max"), "Save") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/projects/p/settings/lead_rounds_max", "PUT", {value: 4}]);
  (field(root, "Lead agent model") as any).value = "model-x";
  await (button(row(root, "lead_model"), "Save") as any).dispatch("click");
  expect(s.calls.at(-1)).toEqual(["/projects/p/settings/lead_model", "PUT", {value: "model-x"}]);
});
