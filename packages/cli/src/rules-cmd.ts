/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of a project from the command line: `hmu rules show`, `set`,
// `keys` and `revisions`. Everyone who sees the project reads them; the
// server refuses a save from anyone but an owner or admin, and its error text
// is what is printed (exit 1). A save is made on the revision just read, or on
// `--if-rev`, so two editors do not overwrite each other (`work.stale`).

import { work } from "@hitmeup/client";
import { type Command, InvalidArgumentError } from "commander";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import { printJson } from "./io.ts";
import { int, type Json, list, str } from "./json.ts";
import { project, type Scope } from "./messages.ts";
import type { Scoped } from "./program-messages.ts";
import { textOf } from "./work-cmd.ts";

const show = (env: Env, s: Scope, v: Json, text: string) =>
  s.json ? printJson(env, v) : env.out(text);

const keysOf = (v: Json): string[] =>
  list(v, "keys").filter((k): k is string => typeof k === "string");

const keyLines = (keys: string[]) =>
  keys.map((k) => `  ${k}  (read it with your knowledge-base tool)\n`).join("");

/** The rules as printed by `show` and after a save. */
export function rulesText(p: string, v: Json): string {
  const rev = int(v, "revision");
  if (rev === 0) return `Project ${p} has no rules.\n`;
  const keys = keysOf(v);
  const text = str(v, "text");
  const lined = text.endsWith("\n") ? text : `${text}\n`;
  const body = text.trim() === "" ? "(no text)\n" : lined;
  const named =
    keys.length === 0 ? "Knowledge-base keys: none\n" : `Knowledge-base keys:\n${keyLines(keys)}`;
  return `Rules of ${p}, revision ${rev}, saved by ${str(v, "author")} at ${str(v, "at")}:\n\n${body}\n${named}`;
}

/** The history, newest first: one line per revision. */
export function revisionsText(p: string, v: Json): string {
  const rows = list(v, "revisions");
  if (rows.length === 0) return `Project ${p} has no rules, so no revisions.\n`;
  const lines = rows.map((r) => {
    const keys = keysOf(r);
    const named = keys.length === 0 ? "" : `  keys: ${keys.join(", ")}`;
    return `  revision ${int(r, "revision")}  ${str(r, "author")}  ${str(r, "at")}${named}\n`;
  });
  return `Revisions of the rules of ${p}, newest first:\n${lines.join("")}`;
}

export interface RulesSet {
  file?: string;
  key?: string[];
  keys?: boolean;
  ifRev?: number;
}

/** Save `text` and `keys` over the revision read now (or `ifRev`); print the new revision. */
async function save(
  env: Env,
  s: Scope,
  p: string,
  want: { text?: string; keys?: string[] },
  ifRev: number | undefined,
) {
  const cur = await call(work.rulesGet(s.client, p));
  const base = ifRev ?? int(cur, "revision");
  const body = { base, text: want.text ?? str(cur, "text"), keys: want.keys ?? keysOf(cur) };
  const v = await call(work.rulesSave(s.client, p, body));
  const n = int(v, "revision");
  const note = n === base ? " (nothing changed)" : "";
  show(env, s, v, `rules of ${p} are at revision ${n}${note}.\n`);
}

export async function rulesShow(env: Env, s: Scope) {
  const p = project(s, env);
  const v = await call(work.rulesGet(s.client, p));
  show(env, s, v, rulesText(p, v));
}

/** Words or --file give the text; --key/--no-keys the keys; what is not given stays as it is. */
export async function rulesSet(env: Env, s: Scope, words: string[], o: RulesSet) {
  if (words.length > 0 && o.file !== undefined)
    throw fail("client.usage", "--file and words exclude each other");
  if ((o.key?.length ?? 0) > 0 && o.keys === false)
    throw fail("client.usage", "--key and --no-keys exclude each other");
  const p = project(s, env);
  const text = textOf(words.length === 0 ? undefined : words.join(" "), o.file);
  const keys = o.keys === false ? [] : o.key;
  if (text === undefined && keys === undefined)
    throw fail("client.usage", "give the text (words or --file) or the keys (--key, --no-keys)");
  await save(
    env,
    s,
    p,
    { ...(text === undefined ? {} : { text }), ...(keys ? { keys } : {}) },
    o.ifRev,
  );
}

/** The named knowledge-base keys, replaced as a whole (none: `--none`); the text stays. */
export async function rulesKeys(env: Env, s: Scope, keys: string[], none?: boolean) {
  if (none === true && keys.length > 0)
    throw fail("client.usage", "--none and keys exclude each other");
  if (none !== true && keys.length === 0)
    throw fail("client.usage", "give the keys, or --none to name no key");
  await save(env, s, project(s, env), { keys }, undefined);
}

export async function rulesRevisions(env: Env, s: Scope) {
  const p = project(s, env);
  const v = await call(work.rulesRevisions(s.client, p));
  show(env, s, v, revisionsText(p, v));
}

const wholeNumber = (v: string) => {
  if (!/^[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
};
const many = (v: string, all: string[] = []) => [...all, v];

/** Register `hmu rules …` on `root`. */
export function rulesCommands(root: Command, env: Env, run: Scoped): void {
  const rules = root
    .command("rules")
    .description(
      "the project's rules: context for every card, and the knowledge-base entries it names",
    );
  rules
    .command("show")
    .description("the current rules and their knowledge-base keys")
    .action(run((s) => rulesShow(env, s)));
  rules
    .command("set [words...]")
    .description("save rules from the words given or --file (an owner or admin of the project)")
    .option("--file <file>", "the rules from a file")
    .option(
      "--key <key>",
      "a knowledge-base entry key to name (repeat for several); replaces the keys",
      many,
    )
    .option("--no-keys", "name no knowledge-base key")
    .option("--if-rev <n>", "only if the rules are still at this revision", wholeNumber)
    .action(run((s, words: string[], o: RulesSet) => rulesSet(env, s, words, o)));
  rules
    .command("keys [keys...]")
    .description(
      "set the named knowledge-base keys, keeping the text: hmu rules keys release-runbook",
    )
    .option("--none", "name no key")
    .action(run((s, keys: string[], o: { none?: boolean }) => rulesKeys(env, s, keys, o.none)));
  rules
    .command("revisions")
    .description("who saved the rules and when, newest first")
    .action(run((s) => rulesRevisions(env, s)));
}
