/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AllowEntry, main, scan } from "./name-check.ts";

const dirs: string[] = [];
// Built from parts, so this file holds no literal hit itself.
const IP = ["192", "168", "1", "5"].join(".");
const HOME = `/${"home"}/bob`;
const HEADER = "/*\n * Project\n * Author: Zorblax Quux\n */\n";

function repo(files: Record<string, string>, git = true): string {
  const dir = mkdtempSync(join(tmpdir(), "name-check-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  if (git) {
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
  }
  return dir;
}

function quiet<T>(fn: () => T): { value: T; out: string } {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { value: fn(), out: lines.join("\n") };
  } finally {
    console.log = log;
  }
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("generic checks", () => {
  test("a clean repository passes with no list", () => {
    expect(quiet(() => main(repo({ "a.ts": "export const a = 1;\n" }), {})).value).toBe(0);
  });
  test("a private address fails", () => {
    expect(scan(repo({ "a.ts": `const h = "${IP}";\n` }), [], [])).toEqual([
      { file: "a.ts", line: 1, kind: "ipv4" },
    ]);
  });
  test("a home path fails", () => {
    expect(quiet(() => main(repo({ "a.ts": `const p = "${HOME}";\n` }), {})).value).toBe(1);
  });
  test("documentation and public addresses pass", () => {
    const text = "192.0.2.1 203.0.113.9 8.8.8.8 172.32.0.1 1.10.0.0.1\n";
    expect(scan(repo({ "a.ts": text }), [], [])).toEqual([]);
  });
  test("code after a block header closing on the same line is scanned", () => {
    const text = `/* Author: Zorblax Quux */ const h = "${IP}"; const p = "${HOME}"; // Zorblax\n`;
    expect(scan(repo({ "a.ts": text }), ["zorblax"], [])).toEqual([
      { file: "a.ts", line: 1, kind: "closed-list" },
      { file: "a.ts", line: 1, kind: "ipv4" },
      { file: "a.ts", line: 1, kind: "home-path" },
    ]);
  });
  test("a word only inside a same-line block header passes", () => {
    const text = "/* Author: Zorblax Quux */ const a = 1;\n";
    expect(scan(repo({ "a.ts": text }), ["zorblax"], [])).toEqual([]);
  });
  test("a folder without Git is walked", () => {
    expect(scan(repo({ "a.ts": `x ${IP}\n` }, false), [], []).length).toBe(1);
  });
});

describe("closed list", () => {
  test("matches in another case, skips the header, never prints the word", () => {
    const dir = repo({ "a.ts": `${HEADER}const a = 1;\n// see ZORBLAX here\n` });
    const list = `${dir}.list`;
    writeFileSync(list, "zorblax\n");
    const { value, out } = quiet(() => main(dir, { HMU_NAME_LIST_FILE: list }));
    rmSync(list);
    expect(value).toBe(1);
    expect(out).toContain("a.ts:6");
    expect(out.toLowerCase()).not.toContain("zorblax");
  });
  test("a word only in the header passes; the list can be a variable", () => {
    const dir = repo({ "a.ts": `${HEADER}const a = 1;\n` });
    expect(quiet(() => main(dir, { HMU_NAME_LIST: "Zorblax,other" })).value).toBe(0);
  });
});

describe("leading comments", () => {
  test("a leading comment without author or contact lines is scanned", () => {
    const dir = repo({
      "a.ts": `// ${IP}\n`,
      "b.ts": "// Zorblax\n",
      "c.ts": `// ${HOME}\n`,
      "d.ts": `// /${"home"}/.cfg\n`,
    });
    const hits = scan(dir, ["zorblax"], []);
    expect(hits.map((h) => h.file).sort()).toEqual(["a.ts", "b.ts", "c.ts", "d.ts"]);
  });
});

describe("allowlist", () => {
  test("a listed file passes, the same pattern elsewhere fails", () => {
    const dir = repo({ "ok/a.test.ts": `const h = "${IP}";\n`, "b.ts": `const h = "${IP}";\n` });
    const allow: AllowEntry[] = [{ file: "ok/*.test.ts", pattern: "ipv4", reason: "private-network test" }];
    expect(scan(dir, [], allow)).toEqual([{ file: "b.ts", line: 1, kind: "ipv4" }]);
  });
});
