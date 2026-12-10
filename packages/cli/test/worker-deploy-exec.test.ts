/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One deploy step run on the worker machine, with small fake commands run
// through this process's own executable: how each kind of end is told, and
// what reaches the command (placeholders, HMU_DEPLOY_* and literal arguments).

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandDeployArgv, runDeployStep } from "../src/worker-deploy-exec.ts";

const root = mkdtempSync(join(tmpdir(), "hmu-deploy-exec-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// Scripts live apart from the folder a step runs in.
const scripts = join(root, "scripts");
const work = join(root, "work");
mkdirSync(scripts);
mkdirSync(work);

const vars = { commit: "abc123", repo: "web", project: "shop" };

/** An argv that runs `source` with this process's own executable; `args` follow the script. */
let n = 0;
function fake(source: string, ...args: string[]): string[] {
  const file = join(scripts, `fake-${n++}.js`);
  writeFileSync(file, source);
  return [process.execPath, file, ...args];
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a command that ends with 0 is ok and its output is the log", async () => {
  const r = await runDeployStep(fake(`console.log("hello"); console.error("careful");`), vars, {
    cwd: work,
  });
  expect(r.outcome).toBe("ok");
  expect(r.exit).toBe(0);
  expect(r.log).toContain("hello");
  expect(r.log).toContain("careful");
  expect(r.truncated).toBe(false);
});

test("a command that ends with another status failed, with its status and its words", async () => {
  const r = await runDeployStep(fake(`console.error("boom"); process.exit(3);`), vars, {
    cwd: work,
  });
  expect(r.outcome).toBe("failed");
  expect(r.exit).toBe(3);
  expect(r.log).toContain("boom");
});

test("a command that runs too long is stopped and its process is gone", async () => {
  const pidFile = join(work, "pid");
  const argv = fake(
    `require("node:fs").writeFileSync(process.argv[2], String(process.pid)); console.log("started"); setInterval(() => {}, 1000);`,
    pidFile,
  );
  const r = await runDeployStep(argv, vars, { cwd: work, timeoutMs: 1500 });
  expect(r.outcome).toBe("timed_out");
  expect(r.exit).toBeUndefined();
  expect(r.log).toContain("started");
  expect(r.log).toContain("was stopped");
  expect(r.secs).toBeLessThan(10);
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(1);
  for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(100);
  expect(alive(pid)).toBe(false);
});

test("a program that cannot be started is told apart from a command that failed", async () => {
  const r = await runDeployStep([join(scripts, "no-such-program")], vars, { cwd: work });
  expect(r.outcome).toBe("not_started");
  expect(r.exit).toBeUndefined();
  expect(r.log).toContain("cannot start");
  // A folder that is not there stops it just the same.
  const away = await runDeployStep(fake(`console.log("never")`), vars, { cwd: join(work, "away") });
  expect(away.outcome).toBe("not_started");
  expect(away.log).not.toContain("never");
});

test("the output cap keeps the end of the log, says it cut, and does not stop the command", async () => {
  const argv = fake(
    `process.stdout.write("x".repeat(100000)); process.stdout.write("THE-END"); process.exit(0);`,
  );
  const r = await runDeployStep(argv, vars, { cwd: work, maxOutput: 200 });
  expect(r.outcome).toBe("ok");
  expect(r.exit).toBe(0);
  expect(r.truncated).toBe(true);
  expect(Buffer.byteLength(r.log)).toBeLessThanOrEqual(200);
  expect(r.log.endsWith("THE-END")).toBe(true);
});

test("placeholders in the arguments and HMU_DEPLOY_* in the environment reach the command", async () => {
  const argv = fake(
    `console.log(JSON.stringify({ args: process.argv.slice(2), env: [process.env.HMU_DEPLOY_COMMIT, process.env.HMU_DEPLOY_REPO, process.env.HMU_DEPLOY_PROJECT], leaked: process.env.HMU_TOKEN_FOR_TEST ?? null }));`,
    "{project}/{repo}@{commit}",
    "--commit={commit}",
    "{commit}{commit}",
    "no placeholder",
  );
  process.env.HMU_TOKEN_FOR_TEST = "must-not-reach-the-command";
  try {
    const r = await runDeployStep(argv, vars, { cwd: work });
    expect(r.outcome).toBe("ok");
    expect(JSON.parse(r.log)).toEqual({
      args: ["shop/web@abc123", "--commit=abc123", "abc123abc123", "no placeholder"],
      env: ["abc123", "web", "shop"],
      leaked: null,
    });
  } finally {
    delete process.env.HMU_TOKEN_FOR_TEST;
  }
});

test("an argument with shell characters is one literal argument; no shell reads it", async () => {
  const marker = join(work, "shell-ran");
  const nasty = [
    `a b; touch ${marker}`,
    `$(touch ${marker})`,
    `\`touch ${marker}\``,
    `x | y > ${marker}`,
    `'single' "double" \\ * ? ~ $HOME {unknown}`,
    "line one\nline two",
    `{project} && touch ${marker}`,
  ];
  const argv = fake(`console.log(JSON.stringify(process.argv.slice(2)));`, ...nasty);
  const r = await runDeployStep(argv, vars, { cwd: work });
  expect(r.outcome).toBe("ok");
  expect(JSON.parse(r.log)).toEqual([...nasty.slice(0, -1), `shop && touch ${marker}`]);
  expect(existsSync(marker)).toBe(false);
});

test("a value is never read again as a placeholder", () => {
  expect(
    expandDeployArgv(["{commit}", "{repo}"], { commit: "{repo}", repo: "{project}", project: "p" }),
  ).toEqual(["{repo}", "{project}"]);
});
