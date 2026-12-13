/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { maskFiles, scrubHome } from "../src/agent-key-scan.ts";
import { holding, stand } from "./agent-key-support.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-mask-"));
  cleanup.push(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("c8: the key the agent writes into its report is masked on disk while the agent still runs", async () => {
  const t = stand();
  cleanup.push(() => rmSync(t.base, { recursive: true, force: true }));
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const hold = join(t.dump, "proceed");
  const report = join(dirname(t.s.cwd), "report.md");
  const running = t
    .job(k)
    .agent([t.programs.claude, "-p"], t.s.cwd, "x", 20_000, [["FAKE_HOLD", hold]]);
  // The fake wrote the key and now waits: the report is masked before the agent ends.
  const masked = `report ${"*".repeat(t.key.length)}\n`;
  let seen = "";
  for (let i = 0; i < 80; i++) {
    seen = existsSync(report) ? readFileSync(report, "utf8") : "";
    if (seen === masked) break;
    await Bun.sleep(50);
  }
  expect(existsSync(join(t.dump, "key-agent.txt"))).toBe(false);
  expect(seen).toBe(masked);
  writeFileSync(hold, "go");
  const done = await running;
  expect(done.exit).toBe(0);
  expect(holding(t.state, t.key)).toEqual([]);
  expect(holding(dirname(t.s.cwd), t.key)).toEqual([]);
  expect(t.offs).toEqual([]);
});

test("a report is masked where it lies: a writer that still holds it open writes into the file that is read", async () => {
  const dir = folder();
  const key = "sk-secret-key-value";
  const stars = "*".repeat(key.length);
  const opened = (name: string, flags: "a" | "w") => {
    const path = join(dir, name);
    const fd = openSync(path, flags);
    writeSync(fd, `key ${key}\n`);
    return { path, fd, ino: statSync(path).ino, size: statSync(path).size };
  };
  // One writer appends, the other keeps its own offset.
  const a = opened("report.md", "a");
  const w = opened("stdout.txt", "w");
  expect(await maskFiles([dir], key, false)).toEqual([]);
  for (const x of [a, w]) {
    expect(statSync(x.path).ino).toBe(x.ino);
    expect(statSync(x.path).size).toBe(x.size);
    writeSync(x.fd, "later line\n");
    closeSync(x.fd);
    expect(readFileSync(x.path, "utf8")).toBe(`key ${stars}\nlater line\n`);
  }
  expect(await maskFiles([dir], key)).toEqual([]);
});

test("a verdict is masked where it lies: the same file and length, still valid JSON", async () => {
  const dir = folder();
  const key = "sk-secret-key-value";
  const path = join(dir, "verdict.json");
  const verdict = { criteria: [{ id: "c1", outcome: "met", reason: `fine, ${key} was seen` }] };
  writeFileSync(path, `${JSON.stringify(verdict, null, 2)}\n`);
  const before = statSync(path);
  expect(await maskFiles([dir], key, false)).toEqual([]);
  const after = statSync(path);
  expect([after.ino, after.size]).toEqual([before.ino, before.size]);
  const text = readFileSync(path, "utf8");
  expect(text).not.toContain(key);
  expect(JSON.parse(text).criteria[0]).toEqual({
    id: "c1",
    outcome: "met",
    reason: `fine, ${"*".repeat(key.length)} was seen`,
  });
});

test("the live beat preserves verdict structure and the final pass removes any remaining key", async () => {
  const dir = folder();
  const verdict = {
    criteria: [{ id: "c1", outcome: "met", reason: "the key is i here" }],
    findings: [
      {
        path: "a/b.ts",
        line: 3,
        text: "see i",
        kind: "defect",
        severity: "critical",
        blocking: true,
      },
    ],
  };
  const path = join(dir, "verdict.json");
  writeFileSync(path, JSON.stringify(verdict));
  writeFileSync(join(dir, "report.md"), "a key i in the report\n");
  expect(await maskFiles([dir], "i", false)).toEqual([]);
  const got = JSON.parse(readFileSync(path, "utf8"));
  expect(got.criteria[0].id).toBe("c1");
  expect(Object.keys(got)).toEqual(["criteria", "findings"]);
  expect(got.criteria[0].outcome).toBe("met");
  expect(got.criteria[0].reason).not.toContain("i");
  expect(got.findings[0]).toMatchObject({
    path: "a/b.ts",
    line: 3,
    kind: "defect",
    blocking: true,
    severity: "critical",
  });
  expect(got.findings[0].text).not.toContain("i");
  expect(await maskFiles([dir], "i")).toEqual([]);
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(join(dir, "report.md"), "utf8")).not.toContain("i");
});

test("a verdict that does not hold the key is not touched", async () => {
  const dir = folder();
  const text = '{"criteria": [{"id":"c1","outcome":"met","reason":"fine"}],\n"findings":[]}\n';
  writeFileSync(join(dir, "verdict.json"), text);
  const before = Bun.file(join(dir, "verdict.json")).lastModified;
  expect(await maskFiles([dir], "sk-not-there")).toEqual([]);
  expect(readFileSync(join(dir, "verdict.json"), "utf8")).toBe(text);
  expect(Bun.file(join(dir, "verdict.json")).lastModified).toBe(before);
});

test("a file the agent has not finished is left while it runs and removed after it, never half-masked", async () => {
  const dir = folder();
  const half = join(dir, "verdict.json");
  writeFileSync(half, '{"reason": "sk-secret-key-value and then');
  expect(await maskFiles([dir], "sk-secret-key-value", false)).toEqual([]);
  expect(existsSync(half)).toBe(true);
  expect(await maskFiles([dir], "sk-secret-key-value", true)).toEqual([]);
  expect(existsSync(half)).toBe(false);
});

test("a file that can be neither masked nor removed is reported, not ignored", async () => {
  const dir = folder();
  const sub = join(dir, "run");
  mkdirSync(sub);
  writeFileSync(join(sub, "report.md"), "key sk-secret-key-value\n");
  // Neither writable (no masking in place) nor removable (the folder is read-only).
  chmodSync(join(sub, "report.md"), 0o400);
  chmodSync(sub, 0o500);
  try {
    const left = await maskFiles([sub], "sk-secret-key-value");
    // A user that may write into a read-only folder (root) masks it; any other cannot, and is told.
    if (process.getuid?.() === 0) expect(left).toEqual([]);
    else expect(left).toEqual(["report.md"]);
  } finally {
    chmodSync(sub, 0o700);
  }
});

test("the final scrub inspects decoded JSON and JSONL before and after masking", async () => {
  const dir = folder();
  const key = "sk-test-encoded";
  const verdict = join(dir, "verdict.json");
  const events = join(dir, "agent-output.jsonl");
  writeFileSync(verdict, '{"landing_note":"sk-\\u0074est-encoded"}');
  writeFileSync(events, '{"environment":{"API_KEY":"sk-\\u0074est-encoded"}}\n');
  expect(await maskFiles([dir], key)).toEqual([]);
  expect(JSON.parse(readFileSync(verdict, "utf8")).landing_note).toBe("*".repeat(key.length));
  expect(existsSync(events)).toBe(false);
});

test("cleanup preserves matching inputs and checkout metadata while quarantining the scope", async () => {
  const dir = folder();
  const key = "sk-test-metadata";
  const input = join(dir, "coordinator.json");
  const named = join(dir, key);
  const link = join(dir, "link");
  writeFileSync(input, key);
  writeFileSync(named, "unchanged");
  symlinkSync(key, link);
  expect((await maskFiles([dir], key)).sort()).toEqual(["coordinator.json", "link", key]);
  expect(readFileSync(input, "utf8")).toBe(key);
  expect(readFileSync(named, "utf8")).toBe("unchanged");
});

test("a hard link or a failed switch-off leaves the home finding pending", async () => {
  const home = folder();
  const dir = folder();
  const key = "sk-test-home-key";
  const leak = join(home, "leak");
  const alias = join(dir, "alias");
  writeFileSync(leak, key);
  linkSync(leak, alias);
  expect(await scrubHome(home, key)).toEqual({ found: ["leak"], blocked: ["leak"] });
  expect(readFileSync(alias, "utf8")).toBe(key);
  rmSync(alias);
  expect(
    await scrubHome(home, key, () => {
      throw Object.assign(new Error("switch-off storage unavailable"), { code: "ENOENT" });
    }),
  ).toEqual({ found: ["leak"], blocked: ["leak"] });
  expect(existsSync(leak)).toBe(true);
  expect(await scrubHome(home, key)).toEqual({ found: ["leak"], blocked: [] });
});
