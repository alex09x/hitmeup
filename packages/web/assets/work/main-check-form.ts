/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The editor of the `main_check` setting: one field per part of the value
// (the command, the `check` profile, the least minutes between runs, the time
// limit, the GitHub CI switch and the repository). The server's limits and
// texts stay the ones that refuse a bad value; here only the shape is read.
import {el} from "./worker-ui.mjs";

type Value = number | boolean | string | string[] | null | Record<string, unknown>;

const FIELDS = {
  argv: "Main check: command",
  profile: "Main check: profile",
  interval: "Main check: least minutes between runs",
  timeout: "Main check: time limit in seconds",
  github: "Main check: also with GitHub CI",
  repo: "Main check: repository",
};

function labelled(label: string, input: HTMLElement): HTMLElement {
  input.setAttribute("aria-label", label);
  return el("label", "stack", el("span", "note", label.replace("Main check: ", "")), input);
}

function whole(input: HTMLInputElement, name: string): number {
  const n = Number(input.value);
  if (input.value.trim() === "" || !Number.isInteger(n)) throw new Error(`${name} takes a whole number.`);
  return n;
}

/// The control of `main_check`, filled from its current value (null: empty).
export function mainCheckControl(current: Value) {
  const v = (current && typeof current === "object" && !Array.isArray(current) ? current : {}) as Record<string, any>;
  const argv = el("textarea", "field") as HTMLTextAreaElement;
  argv.rows = 3; argv.value = Array.isArray(v.argv) ? v.argv.join("\n") : "";
  argv.placeholder = "one argument per line";
  const profile = el("input", "field") as HTMLInputElement;
  profile.type = "text"; profile.value = v.profile ?? "";
  const interval = el("input", "field") as HTMLInputElement;
  interval.type = "number"; interval.value = String(v.min_interval_minutes ?? 15);
  const timeout = el("input", "field") as HTMLInputElement;
  timeout.type = "number"; timeout.value = String(v.timeout_s ?? 1800);
  const github = el("select", "field") as HTMLSelectElement;
  for (const [value, text] of [["false", "off"], ["true", "on"]]) {
    const o = el("option", "", text) as HTMLOptionElement; o.value = value; github.append(o);
  }
  github.value = String(v.also_with_github === true);
  const repo = el("input", "field") as HTMLInputElement;
  repo.type = "text"; repo.value = v.repo ?? "";
  const input = el("div", "stack",
    labelled(FIELDS.argv, argv), labelled(FIELDS.profile, profile),
    labelled(FIELDS.interval, interval), labelled(FIELDS.timeout, timeout),
    labelled(FIELDS.github, github), labelled(FIELDS.repo, repo));
  const read = (): Value => {
    const args = argv.value.split("\n").map(a => a.trim()).filter(a => a !== "");
    if (args.length === 0) throw new Error("Enter the check command, or reset the setting to have none.");
    const value: Record<string, unknown> = {
      argv: args, profile: profile.value.trim(),
      min_interval_minutes: whole(interval, "The interval"),
      timeout_s: whole(timeout, "The time limit"),
      also_with_github: github.value === "true",
    };
    if (repo.value.trim() !== "") value.repo = repo.value.trim();
    return value;
  };
  return {input, read};
}
