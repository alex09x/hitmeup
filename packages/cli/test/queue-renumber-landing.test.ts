/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue --once` against a local server and real local repositories:
// two candidates take the same next migration number; the Queue lands the
// first as it is and moves the second to the next free number itself, then
// runs the profile's checks on the result.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { type Env, run } from "../src/index.ts";
import { Git } from "../src/runner-git.ts";

const owner = { name: "Test Owner", email: "owner@example.org" };
const SCHEMA = "packages/store/src/schema";
const INDEX = `${SCHEMA}/index.ts`;
const pad = (n: number) => String(n).padStart(3, "0");
const mig = (n: number) => `${SCHEMA}/server/v${pad(n)}.sql`;
const COLUMN = (name: string) => `ALTER TABLE t ADD COLUMN ${name} TEXT;\n`;

/** The migration list as the generator writes it, for the given numbers. */
function indexText(numbers: number[]): string {
  const imports = numbers.map(
    (n) => `import server${pad(n)} from "./server/v${pad(n)}.sql" with { type: "text" };`,
  );
  const head = "export const SERVER: readonly Migration[] = [";
  const list =
    numbers.length === 1
      ? `${head}[${numbers[0]}, server${pad(numbers[0] as number)}]];`
      : [head, ...numbers.map((n) => `  [${n}, server${pad(n)}],`), "];"].join("\n");
  return `// The ordered migrations.\n\nimport type { Migration } from "../migrate.ts";\n${imports.join("\n")}\n\n${list}\n`;
}

// What a check of the profile does: apply the migrations to a clean database and to one
// already at the previous schema (with a row in it), and read the list the way the store does.
const CHECK = `import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
const dir = "${SCHEMA}/server";
const files = readdirSync(dir).filter((f) => /^v\\d{3}\\.sql$/.test(f)).sort();
files.forEach((f, i) => {
  if (f !== \`v\${String(i + 1).padStart(3, "0")}.sql\`) throw new Error(\`gap at \${f}\`);
});
const listed = [...readFileSync("${INDEX}", "utf8").matchAll(/\\[(\\d+), server\\d+\\]/g)].map((m) => Number(m[1]));
if (listed.join() !== files.map((_, i) => i + 1).join()) throw new Error("the list is not the files");
const sql = files.map((f) => readFileSync(\`\${dir}/\${f}\`, "utf8"));
const clean = new Database(":memory:");
for (const s of sql) clean.exec(s);
const previous = new Database(":memory:");
for (const s of sql.slice(0, -1)) previous.exec(s);
previous.exec("INSERT INTO t (id) VALUES (1)");
previous.exec(sql[sql.length - 1] as string);
console.log("migrations applied:", files.length);
`;

// Renumbering needs `merge-tree --write-tree` (git 2.38): an older git keeps the red answer.
const gitVersion = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
const modernGit =
  gitVersion !== null &&
  (Number(gitVersion[1]) > 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) >= 38));
const renumbers = test.skipIf(!modernGit);

interface Cand {
  migrations: Record<number, string>;
  files?: Record<string, string>;
}

describe("a colliding migration number at landing", () => {
  const steps: Record<string, unknown>[] = [];
  let entry: Record<string, unknown> = {};
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const p = new URL(req.url).pathname;
      const json = (v: unknown) => Response.json(v);
      if (p === "/v1/agent-auth/challenge")
        return json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (p === "/v1/agent-auth/session")
        return json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      if (p === "/v1/projects/P1/queue/claim") return json({ entry });
      if (p === "/v1/projects/P1/queue/7/step") {
        const body = (await req.json()) as Record<string, unknown>;
        steps.push(body);
        if (body.action === "intent") return json({ phase: "landing", state: "landing" });
        if (body.action === "observed" || body.action === "contained")
          return json({ state: "done" });
        if (body.action === "red") return json({ state: "ready" });
        if (body.action === "recheck") return json({ state: "review" });
        return json({ ok: true });
      }
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));

  /** A repository whose base holds migration 1 and a check; each candidate branches from it. */
  async function world(cands: Cand[], issue?: number) {
    const d = mkdtempSync(join(tmpdir(), "hmu-renumber-"));
    const g = new Git(["PATH", "HOME"], owner);
    const plain = async (cwd: string, list: string[]) =>
      Git.said(await g.run(cwd, undefined, list), list);
    const seed = join(d, "seed");
    const put = (files: Record<string, string>) => {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(join(seed, file, ".."), { recursive: true });
        writeFileSync(join(seed, file), text);
      }
    };
    mkdirSync(seed);
    await plain(seed, ["init", "--quiet", "-b", "main"]);
    put({
      "NOTES.md": "x\n",
      "check-migrations.ts": CHECK,
      [mig(1)]: "CREATE TABLE t (id INTEGER);\n",
      [INDEX]: indexText([1]),
    });
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "first"]);
    const url = join(d, "origin.git");
    await plain(d, ["clone", "--quiet", "--bare", "--", seed, url]);
    const base = await plain(seed, ["rev-parse", "HEAD"]);
    const heads: string[] = [];
    for (const [i, c] of cands.entries()) {
      await plain(seed, ["checkout", "--quiet", "-b", `cand${i}`, base]);
      const numbers = [1, ...Object.keys(c.migrations).map(Number)];
      put({
        ...Object.fromEntries(Object.entries(c.migrations).map(([n, s]) => [mig(Number(n)), s])),
        [INDEX]: indexText(numbers),
        ...c.files,
      });
      await plain(seed, ["add", "--all"]);
      await plain(seed, [
        "commit",
        "--quiet",
        "-m",
        `Change ${i + 1}`,
        "-m",
        `Ticket: web#${i + 1}`,
      ]);
      heads.push(await plain(seed, ["rev-parse", "HEAD"]));
      await plain(seed, ["push", "--quiet", "--", url, `HEAD:refs/heads/hmu/web-${i + 1}/r1`]);
    }
    const config = join(d, "config");
    keys.save(config, {
      server: `http://127.0.0.1:${server.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "lander",
      agent_id: "A9",
      device_id: "D9",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    const checks = [[process.execPath, "check-migrations.ts"]];
    mkdirSync(join(config, "queue", "shop"), { recursive: true });
    writeFileSync(
      join(config, "queue", "shop", "lander.json"),
      JSON.stringify({
        agent_id: "A9",
        repo: "web",
        url,
        base: "main",
        profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", checks, 60) } },
        git_env: ["PATH", "HOME"],
      }),
    );
    const env = (out: string[]): Env => ({
      configDir: config,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      write: () => {},
      var: (k) => (k === "HMU_WORKER_ANY_OS" ? "1" : undefined),
      openUrl: () => false,
      sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
      hostname: "box",
      prompt: () => undefined,
      now: () => Date.now(),
    });
    const show = async (list: string[]) => Git.said(await g.run(d, undefined, list), list);
    return {
      url,
      async land(i: number) {
        entry = {
          id: 7,
          fence: 3,
          name: `web#${i + 1}`,
          title: `Change ${i + 1}`,
          ticket_id: `01abcdefghjkmnpqrstvwxyz0${i}`,
          phase: "checking",
          lease_ms: 600_000,
          author: owner,
          ...(issue === undefined ? {} : { issue, issue_final: true }),
          repo: { name: "web", url, base: "main" },
          profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
          source: {
            base,
            head: heads[i],
            ref: `refs/heads/hmu/web-${i + 1}/r1`,
            conflicts: [],
          },
        };
        steps.length = 0;
        const out: string[] = [];
        const code = await run(["--as", "shop/lander", "queue", "--once"], env(out));
        const acts = steps.map((s) => s.action).filter((a) => a !== "renew");
        return { code, acts, said: out.join("") };
      },
      file: (path: string) => show(["--git-dir", url, "show", `main:${path}`]),
      files: async () =>
        (await show(["--git-dir", url, "ls-tree", "-r", "--name-only", "main"])).split("\n"),
      body: () => show(["--git-dir", url, "log", "-1", "--format=%B", "main"]),
      main: () => show(["--git-dir", url, "rev-parse", "main"]),
    };
  }

  const first: Cand = { migrations: { 2: COLUMN("a") } };

  renumbers(
    "the second of two candidates with the same number lands as number +1, its checks run on the result",
    async () => {
      const w = await world([first, { migrations: { 2: COLUMN("b") } }]);
      const one = await w.land(0);
      expect(one.acts).toEqual(["intent", "observed"]);
      const two = await w.land(1);
      expect(two.acts).toEqual(["intent", "observed"]);
      expect(two.said).toContain("migration renumbered at landing: server v002 -> v003");
      // The Runner did not check it: the intent carries the checks the Queue ran, no checked_by.
      const intent = steps.find((s) => s.action === "intent") ?? {};
      expect(intent.checked_by).toBeUndefined();
      expect(JSON.stringify(intent.checks)).toContain("migrations applied: 3");
      expect(await w.file(mig(2))).toBe(COLUMN("a").trim());
      expect(await w.file(mig(3))).toBe(COLUMN("b").trim());
      expect(await w.file(INDEX)).toBe(indexText([1, 2, 3]).trim());
    },
    60_000,
  );

  renumbers(
    "a check that fails on the renumbered result ends red",
    async () => {
      // The same column twice, written differently: git conflicts on the number, and the second
      // migration fails when it runs after the first.
      const w = await world([
        first,
        { migrations: { 2: "ALTER TABLE t ADD COLUMN a INTEGER;\n" } },
      ]);
      await w.land(0);
      const before = await w.main();
      const two = await w.land(1);
      expect(two.acts).toEqual(["red"]);
      const red = steps.find((s) => s.action === "red") ?? {};
      expect(String(red.why)).toContain("A candidate check did not pass.");
      expect(await w.main()).toBe(before);
    },
    60_000,
  );

  test("any other conflict next to the colliding migration is red with the usual text and evidence", async () => {
    const w = await world([
      { migrations: { 2: COLUMN("a") }, files: { "NOTES.md": "one\n" } },
      { migrations: { 2: COLUMN("b") }, files: { "NOTES.md": "two\n" } },
    ]);
    await w.land(0);
    const two = await w.land(1);
    expect(two.acts).toEqual(["red"]);
    const red = steps.find((s) => s.action === "red") ?? {};
    expect(red.why).toBe("The candidate conflicts with the current base.");
    const v = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
    const listed = v !== null && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 38));
    // Both candidates wrote the same list (identical edits merge), so the index is not a conflict.
    const evidence = red.conflicts as { base: string; paths: string[]; diff: null }[];
    if (listed) {
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.base).toBe(await w.main());
      expect([...(evidence[0]?.paths ?? [])].sort()).toEqual([mig(2), "NOTES.md"].sort());
      expect(evidence[0]?.diff).toBeNull();
    } else expect(evidence).toEqual([]);
  }, 60_000);

  renumbers(
    "two migrations against a base that took the first number get N+1 and N+2, and the message stays",
    async () => {
      const w = await world([first, { migrations: { 2: COLUMN("b"), 3: COLUMN("c") } }], 5);
      await w.land(0);
      const two = await w.land(1);
      expect(two.acts).toEqual(["intent", "observed"]);
      expect(two.said).toContain("server v002 -> v003, server v003 -> v004");
      expect(await w.file(mig(3))).toBe(COLUMN("b").trim());
      expect(await w.file(mig(4))).toBe(COLUMN("c").trim());
      expect(await w.file(INDEX)).toBe(indexText([1, 2, 3, 4]).trim());
      const body = await w.body();
      expect(body.startsWith("Change 2\n")).toBe(true);
      expect(body).toContain("Ticket: web#2");
      expect(body).toContain("Fixes #5");
    },
    60_000,
  );

  test("a git that cannot name conflicts (no merge-tree --write-tree) keeps the old red answer", async () => {
    const w = await world([first, { migrations: { 2: COLUMN("b") } }]);
    await w.land(0);
    const before = await w.main();
    // A git before 2.38: it does not know merge-tree --write-tree.
    const real = Bun.which("git") as string;
    const bin = mkdtempSync(join(tmpdir(), "hmu-oldgit-"));
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" merge-tree "*--write-tree*) echo "usage: git merge-tree" >&2; exit 129;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ""}`;
    try {
      const two = await w.land(1);
      expect(two.acts).toEqual(["red"]);
      const red = steps.find((s) => s.action === "red") ?? {};
      expect(red.why).toBe("The candidate conflicts with the current base.");
      expect(two.said).not.toContain("renumbered");
      expect(await w.main()).toBe(before);
    } finally {
      process.env.PATH = path;
    }
  }, 60_000);
});
