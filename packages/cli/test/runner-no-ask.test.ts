/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent's own question tool is withheld from a shape Run that may not ask:
// the command of a Claude Code shape Run with `shape.may_ask` false has the
// switch; with true or no flag, a non-shape Run, and a program with no switch
// it is unchanged; and the real shape Run launch builds its command that way.

import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutQuestions } from "../src/runner-no-ask.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  endsOf,
  killAll,
  machine,
  program,
  type Worker,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

const SWITCH = "--disallowedTools=AskUserQuestion";
const shape = (may_ask?: boolean) => ({
  run: { purpose: "shape" },
  shape: may_ask === undefined ? {} : { may_ask },
});

test("a Claude Code shape Run that may not ask gets the switch before its prompt", () => {
  const argv = ["/usr/bin/claude", "-p", "the prompt"];
  expect(withoutQuestions(shape(false), argv, true)).toEqual([
    "/usr/bin/claude",
    "-p",
    SWITCH,
    "the prompt",
  ]);
  expect(withoutQuestions(shape(false), ["claude", "-p"], false)).toEqual(["claude", "-p", SWITCH]);
});

test("with may_ask true or absent the command of a Claude Code shape Run is unchanged", () => {
  const argv = ["claude", "-p", "the prompt"];
  expect(withoutQuestions(shape(true), argv, true)).toEqual(argv);
  expect(withoutQuestions(shape(undefined), argv, true)).toEqual(argv);
  expect(withoutQuestions({ run: { purpose: "shape" } }, argv, true)).toEqual(argv);
});

test("a non-shape Run and a program with no such switch keep their command", () => {
  const claude = ["claude", "-p", "the prompt"];
  const lead = { run: { purpose: "lead" }, shape: { may_ask: false } };
  expect(withoutQuestions(lead, claude, true)).toEqual(claude);
  const other = ["codex", "exec", "the prompt"];
  expect(withoutQuestions(shape(false), other, true)).toEqual(other);
});

const shapeH = (id: string, may_ask: boolean | undefined) => ({
  ...handoffOf(id, "shape", []),
  request: { id: "R1", name: "web", code: "web", title: "Site", text: "a site" },
  // The question round is used (`round` 1) after a lead's return; the server's flag follows it.
  shape: {
    round: 1,
    feedback: "the lead's findings",
    ...(may_ask === undefined ? {} : { may_ask }),
  },
});

const takeShape = (w: Worker, id: string, may_ask: boolean | undefined) =>
  w.as(() => w.r.take(shapeH(id, may_ask), performance.now(), () => {}));

const DRAFT = `printf '%s' '{"kind":"draft","spec":"s","assumptions":[],"tickets":[{"title":"t","criteria":["c"],"profile":"web"}]}' > "$HMU_SHAPE_RESULT"`;

/** The arguments the fake agent got, one per line of the file its script wrote. */
async function argvOf(may_ask: boolean | undefined): Promise<string[]> {
  const m = machine();
  // The program is named claude, so the runner knows it as Claude Code.
  m.bin = join(m.dir, "claude");
  program(m, "a", `printf '%s\\n' "$@" > '${m.dir}/argv'\n${DRAFT}`);
  const w = worker(m);
  expect(await takeShape(w, "S1", may_ask)).toBe("ran");
  w.close();
  expect(endsOf(m)).toHaveLength(1);
  return readFileSync(join(m.dir, "argv"), "utf8").split("\n");
}

test("the real shape Run launch starts a Claude Code agent without its question tool when the Request's question round is used", async () => {
  const off = await argvOf(false);
  expect(off).toContain(SWITCH);
  // The prompt stays the last argument (the file ends with a newline).
  expect(off.indexOf(SWITCH)).toBeLessThan(off.length - 2);
  const on = await argvOf(true);
  expect(on).not.toContain(SWITCH);
  expect(await argvOf(undefined)).not.toContain(SWITCH);
});
