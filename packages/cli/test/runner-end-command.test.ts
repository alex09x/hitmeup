/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a Run runs the machine owner's end-of-run commands, if any.

import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Routing } from "../src/route-config.ts";
import { runEndCommands } from "../src/runner-end-command.ts";
import type { Git } from "../src/runner-git.ts";
import { clean, runDir } from "../src/runner-place.ts";

// The command gets the copy's real path, so the folder is a real one (macOS /var is a link).
const root = realpathSync(mkdtempSync(join(tmpdir(), "hmu-end-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** A temporary script: records its arguments and whether the folder was there, then runs `body`. */
function script(body: string, seq?: string, tag = ""): { bin: string; record: string } {
  const dir = join(root, `bin${n++}`);
  mkdirSync(dir);
  const bin = join(dir, "widget-tool");
  const record = join(dir, "record");
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$@" >> '${record}'\n${seq ? `echo '${tag}' >> '${seq}'\nsleep 0.2\n` : ""}if [ -d "$2" ]; then echo present >> '${record}'; fi\n${body}\n`,
    { mode: 0o755 },
  );
  return { bin, record };
}

const git = { drop: async () => {} } as unknown as Git;
const handoff = { run: { id: "RUN1" }, repo: { name: "shop" } };
const cfg = { repos: {} } as never;

function setup(tree = true) {
  const state = join(root, `state${n++}`);
  const dir = runDir(state, "shop", "RUN1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "f"), "x");
  if (tree) mkdirSync(join(dir, "tree"));
  return { state, dir, tree: join(dir, "tree") };
}

test("no setting: no program starts and the folder is removed", async () => {
  const f = script("exit 0");
  const { state, dir } = setup();
  const lines: string[] = [];
  await clean(git, cfg, state, handoff, { log: (l) => lines.push(l) });
  expect(existsSync(f.record)).toBe(false);
  expect(lines).toEqual([]);
  expect(existsSync(dir)).toBe(false);
});

test("two commands run in order and every {path} gets the checkout", async () => {
  const seq = join(root, `seq${n++}`);
  const a = script("exit 0", seq, "first");
  const b = script("exit 0", seq, "second");
  const { state, dir, tree } = setup();
  const lines: string[] = [];
  const setting = {
    commands: [
      [a.bin, "--folder", "{path}", "x"],
      [b.bin, "--in", "{path}/sub", "{path}"],
    ],
    timeout_s: 10,
  };
  await clean(git, cfg, state, handoff, { setting, log: (l) => lines.push(l) });
  expect(readFileSync(a.record, "utf8")).toBe(`--folder ${tree} x\npresent\n`);
  expect(readFileSync(b.record, "utf8")).toBe(`--in ${tree}/sub ${tree}\n`);
  expect(readFileSync(seq, "utf8")).toBe("first\nsecond\n");
  expect(lines).toEqual([
    `end-of-run command 1 ok for ${tree}: (no output)`,
    `end-of-run command 2 ok for ${tree}: (no output)`,
  ]);
  expect(existsSync(dir)).toBe(false);
});

test("the commands run before the folder is removed", async () => {
  const f = script("exit 0");
  const { state, tree } = setup();
  await clean(git, cfg, state, handoff, {
    setting: { commands: [[f.bin, "--folder", "{path}"]], timeout_s: 10 },
    log: () => {},
  });
  expect(readFileSync(f.record, "utf8")).toBe(`--folder ${tree}\npresent\n`);
});

test("a non-zero exit is one line and the next command still runs", async () => {
  const bad = script("exit 3");
  const good = script("exit 0");
  const { state, dir, tree } = setup();
  const lines: string[] = [];
  await clean(git, cfg, state, handoff, {
    setting: {
      commands: [
        [bad.bin, "{path}"],
        [good.bin, "{path}"],
      ],
      timeout_s: 10,
    },
    log: (l) => lines.push(l),
  });
  expect(lines).toEqual([
    `end-of-run command 1 failed for ${tree}: (no output)`,
    `end-of-run command 2 ok for ${tree}: (no output)`,
  ]);
  expect(existsSync(good.record)).toBe(true);
  expect(existsSync(dir)).toBe(false);
});

test("a command over the timeout is killed and logged", async () => {
  const f = script("exec sleep 30");
  const { state, dir } = setup();
  const lines: string[] = [];
  const t = Date.now();
  await clean(git, cfg, state, handoff, {
    setting: { commands: [[f.bin, "{path}"]], timeout_s: 1 },
    log: (l) => lines.push(l),
  });
  expect(Date.now() - t).toBeLessThan(10_000);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("end-of-run command 1 ");
  expect(lines[0]).toContain("timed out");
  expect(existsSync(dir)).toBe(false);
});

test("a program that cannot start is one line and the Run still ends", async () => {
  const { state, dir, tree } = setup();
  const lines: string[] = [];
  await clean(git, cfg, state, handoff, {
    setting: { commands: [[join(root, "missing", "widget-tool"), "{path}"]], timeout_s: 10 },
    log: (l) => lines.push(l),
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("end-of-run command 1 ");
  expect(lines[0]).toContain(tree);
  expect(existsSync(dir)).toBe(false);
});

test("a log that throws does not fail the step", async () => {
  await runEndCommands(root, {
    setting: { commands: [[join(root, "missing", "widget-tool")]], timeout_s: 10 },
    log: () => {
      throw new Error("log broke");
    },
  });
});

test("the routing file refuses an empty command and an empty program name", () => {
  const ok = Routing.safeParse({ end_of_run: { commands: [["a", "{path}"]], timeout_s: 5 } });
  expect(ok.success).toBe(true);
  const empty = Routing.safeParse({ end_of_run: { commands: [[]], timeout_s: 5 } });
  expect(empty.success).toBe(false);
  expect(empty.error?.issues[0]?.message).toContain("is not empty");
  const noName = Routing.safeParse({ end_of_run: { commands: [[""]], timeout_s: 5 } });
  expect(noName.success).toBe(false);
  expect(noName.error?.issues[0]?.message).toContain("program name");
});

test("one call per checkout: tree first, then the others by name", async () => {
  const f = script("exit 0");
  const { state, dir, tree } = setup();
  mkdirSync(join(dir, "zeta", ".git"), { recursive: true });
  mkdirSync(join(dir, "alpha"), { recursive: true });
  writeFileSync(join(dir, "alpha", ".git"), "gitdir: x");
  mkdirSync(join(dir, "plain"));
  await clean(git, cfg, state, handoff, {
    setting: { commands: [[f.bin, "--folder", "{path}"]], timeout_s: 10 },
    log: () => {},
  });
  expect(readFileSync(f.record, "utf8")).toBe(
    `--folder ${tree}\npresent\n--folder ${join(dir, "alpha")}\npresent\n--folder ${join(dir, "zeta")}\npresent\n`,
  );
  expect(existsSync(dir)).toBe(false);
});

test("no checkout in the Run folder: no call, the folder is removed", async () => {
  const f = script("exit 0");
  const { state, dir } = setup(false);
  mkdirSync(join(dir, "plain"));
  await clean(git, cfg, state, handoff, {
    setting: { commands: [[f.bin, "{path}"]], timeout_s: 10 },
    log: () => {},
  });
  expect(existsSync(f.record)).toBe(false);
  expect(existsSync(dir)).toBe(false);
});

/** Run one command with the given shell body and return the log lines. */
async function logged(body: string, timeout_s = 10): Promise<{ lines: string[]; path: string }> {
  const f = script(body);
  const path = join(root, `p${n++}`);
  const lines: string[] = [];
  await runEndCommands(path, {
    setting: { commands: [[f.bin, "{path}"]], timeout_s },
    log: (l) => lines.push(l),
  });
  return { lines, path };
}

test("c1 a successful command logs its first stdout line", async () => {
  const { lines, path } = await logged("echo hello");
  expect(lines).toEqual([`end-of-run command 1 ok for ${path}: hello`]);
});

test("c2 no output at all", async () => {
  const { lines } = await logged("exit 0");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEndWith(": (no output)");
});

test("c3 stdout empty, stderr warn", async () => {
  const { lines } = await logged("echo warn >&2");
  expect(lines[0]).toEndWith(": warn");
});

test("c4 an empty first line is no output, not a later line", async () => {
  const { lines } = await logged("printf '\\nlater\\n'");
  expect(lines[0]).toEndWith(": (no output)");
  expect(lines[0]).not.toContain("later");
});

test("c5 only the first line of multi-line output", async () => {
  const { lines } = await logged("echo one; echo two; echo three >&2");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEndWith(": one");
});

test("c6 a long first line is cut at 200 characters", async () => {
  const { lines, path } = await logged("printf 'a%.0s' $(seq 1 300)");
  expect(lines[0]).toBe(`end-of-run command 1 ok for ${path}: ${"a".repeat(200)}`);
});

test("c7 a control character becomes a space", async () => {
  const { lines } = await logged("printf 'a\\001b\\tc\\n'");
  expect(lines[0]).toEndWith(": a b c");
});

test("c8 a non-zero exit logs one failed line", async () => {
  const { lines } = await logged("echo boom >&2; exit 2");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("failed");
  expect(lines[0]).toEndWith(": boom");
});

test("c9 a timeout logs one timed out line", async () => {
  const { lines } = await logged("exec sleep 30", 1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("timed out");
});

test("c10 a program that cannot start logs one line", async () => {
  const lines: string[] = [];
  await runEndCommands(root, {
    setting: { commands: [[join(root, "missing", "tool")]], timeout_s: 10 },
    log: (l) => lines.push(l),
  });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("could not start");
});

test("c11 a throwing log with a successful command does not throw", async () => {
  const f = script("echo hi");
  await runEndCommands(root, {
    setting: { commands: [[f.bin, "{path}"]], timeout_s: 10 },
    log: () => {
      throw new Error("log broke");
    },
  });
});

test("a background child holding the pipes keeps the output and the ok result", async () => {
  const { lines } = await logged("echo hello; sleep 4 &", 1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(" ok for ");
  expect(lines[0]).toEndWith(": hello");
});
