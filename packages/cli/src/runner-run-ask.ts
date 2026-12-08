/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build or fix Run that ends with an ask (no Rust reference): instead of a
// change, the agent writes `ask.json` beside its report, `{project, title,
// text}`, and the Runner ends the Run with that ask. The project must be one
// the hand-off named as linked; anything else is a clear error that ends the
// Run as failed.

import { join } from "node:path";
import { ask } from "@hitmeup/proto";
import { list } from "./json.ts";
import { type Pinned, readNamed } from "./runner-report.ts";
import { jsonError, ValidationFailure } from "./runner-validation.ts";

/** The file the agent writes its ask to, beside the report at `report`. */
export const askFile = (report: string) => join(report, "..", "ask.json");

const ASK_BYTES = 64 * 1024;

/** The names of the linked projects the hand-off `h` lists. */
export const linkedNames = (h: unknown): string[] =>
  list(h, "linked_projects").filter((x): x is string => typeof x === "string");

/** Check an agent's ask `v` against the linked projects `linked`; throws why it is refused. */
export function checkAsk(v: unknown, linked: string[]): ask.RunAsk {
  if (v === null || typeof v !== "object" || Array.isArray(v))
    throw new ValidationFailure("The ask must be a JSON object with project, title and text.");
  const o = v as Record<string, unknown>;
  const given = (k: string) => typeof o[k] === "string" && (o[k] as string).trim() !== "";
  if (!given("project"))
    throw new ValidationFailure(
      "The ask names no project: give `project`, one of the linked projects.",
    );
  if (!given("title")) throw new ValidationFailure("The ask has no title: give `title`.");
  const project = (o.project as string).trim();
  if (!linked.includes(project)) {
    const known = linked.length === 0 ? "this project has none" : linked.join(", ");
    throw new ValidationFailure(
      `The project "${project.slice(0, 100)}" is not a linked project, so it cannot be asked. Linked projects: ${known}.`,
    );
  }
  const typed = ask.RunAsk.safeParse({ ...o, project, title: (o.title as string).trim() });
  if (!typed.success) throw new ValidationFailure(`The ask is not valid: ${typed.error.message}`);
  return typed.data;
}

/** The ask the agent left in the pinned Run folder; undefined when it left none. */
export function readAsk(h: unknown, dir: Pinned): ask.RunAsk | undefined {
  let text: string;
  try {
    text = readNamed(dir, "ask.json", ASK_BYTES);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw jsonError("ask", text, e as Error);
  }
  return checkAsk(v, linkedNames(h));
}

/** What the agent is told of asking, put in the prompt of a Run: the linked names and how to ask. */
export function askRules(h: unknown, report: string): string {
  const names = linkedNames(h);
  if (names.length === 0) return "";
  return (
    `\n# Asking another project\nProjects linked to this one that can take an ask: ${names.join(", ")}.\n` +
    `If this Ticket cannot be done without something from one of them, do not change anything: write the file ${askFile(report)} with JSON {"project": NAME, "title": SHORT TITLE, "text": WHAT YOU NEED AND WHY}, then stop. The Ticket then waits for their answer, and your next Run gets it with the thread. Use it only for that; otherwise do the Ticket.\n` +
    `If you do not agree with their answer to an earlier ask of this Ticket, ask the same project again and add "previous": THE ask ID OF THAT EARLIER ASK (its \`ask\` in the hand-off); the new thread then starts with the old one.\n`
  );
}
