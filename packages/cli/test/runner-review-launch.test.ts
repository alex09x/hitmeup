/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The process boundary of a review Run, compared with a manual launch of the
// same program: a person who opens a shell in a checkout of the candidate and
// starts a tool there. A synthetic agent of each family runs a fake tool from
// the review checkout; the tool records what it sees and connects to a local
// endpoint with a real HTTP request.
//
// What a program can see of its launch (its whole environment, PATH, HOME, XDG,
// the folder it runs in) is the same as by hand, except what the Run adds or
// removes on purpose: the first describe block lists every difference of the
// environment and allows only those. The other difference is in the sandbox of an
// agent that has one. An ACP adapter's sandbox is its session mode, and the owner's
// role policy names the mode that opens it (`session_options.mode`, for example
// full access). The Run used to drop that mode for every catalog agent, so an
// agent that offers it (a reviewer of another family than the builder) ran in
// its default mode, where the kernel refuses its commands the network, while
// the same agent started by hand with the mode connects. The second describe block
// starts the agent by hand and through a review Run, with a restriction of the
// operating system as the sandbox, and compares what the agent is sent and what
// its tool reaches. The mode is now set whenever the agent offers it; an agent
// that does not offer it keeps its own and the Run goes on.

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { work } from "@hitmeup/proto";
import type { Job } from "../src/runner-job.ts";
import { reviewRun } from "../src/runner-purpose.ts";
import { canDenyNetwork } from "./fixtures/os-sandbox.ts";
import {
  type Agent,
  git,
  origin,
  reviewJob,
  type Seen,
  toolScript,
} from "./runner-review-support.ts";

const OK = '{"criteria":[{"id":"c1","outcome":"met"}]}';
const SECRET = "synthetic-value-of-a-service-token";
const d = realpathSync(mkdtempSync(join(tmpdir(), "hmu-review-launch-")));
const [bin, rec, manual] = ["bin", "rec", "manual"].map((n) => join(d, n)) as [
  string,
  string,
  string,
];
for (const p of [bin, rec, join(d, "home"), join(d, "xdg")]) mkdirSync(p);

// The environment a person's shell has, in synthetic values, and the worker's own inputs.
const saved = { ...process.env };
afterAll(() => {
  process.env = saved;
});
const TOOL_ENV = {
  HOME: join(d, "home"),
  XDG_CONFIG_HOME: join(d, "xdg", "config"),
  XDG_CACHE_HOME: join(d, "xdg", "cache"),
  XDG_DATA_HOME: join(d, "xdg", "data"),
  FAKETOOL_PROFILE: "synthetic-profile",
};
Object.assign(process.env, TOOL_ENV, {
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  TOOLREC: rec,
  SYNTH_SERVICE_TOKEN: SECRET,
  HMU_CONFIG_DIR: "/synthetic/worker/config",
  HMU_TOKEN: "synthetic-worker-token",
  FIXTURE_SHELL_MODES: "env,net,fail",
  FIXTURE_SHELL_VERDICT: OK,
  // The endpoint is local: no proxy of this machine stands between it and the tool.
  NO_PROXY: "127.0.0.1",
  no_proxy: "127.0.0.1",
});

// A deterministic local endpoint; it keeps who asked.
const hits: string[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) => {
    hits.push(req.headers.get("x-tag") ?? "");
    return new Response("pong");
  },
});
afterAll(() => server.stop(true));
process.env.FAKETOOL_ENDPOINT = `http://127.0.0.1:${server.port}/ping`;

const tool = join(bin, "faketool");
writeFileSync(tool, toolScript([...Object.keys(TOOL_ENV), "PATH", "TMPDIR"]));
chmodSync(tool, 0o755);

const [url, base, head] = await origin(d);
const checks = [["sh", "-c", "exit 0"]];
const digest = work.profileDigest("web", 1, "web", checks, 60);
const store = { url, base, head, digest, checks };
const job = (
  argv: string[],
  protocol: string | undefined,
  seen: Seen[],
  state: string,
  agent?: Agent,
): Job => reviewJob(store, argv, protocol, seen, state, agent);

// The agents: one of each family, each running the fake tool in its folder.
const FIXTURE = join(import.meta.dir, "fixtures", "fixture-failing-shell.ts");
/** A program with a stream agent's name that runs the fixture in that format. */
function named(name: string): string {
  const dir = join(d, "agents");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" ${name}\n`);
  chmodSync(path, 0o755);
  return path;
}
const PLAIN =
  'for m in env net fail; do faketool $m; done; printf "%s" "$FIXTURE_SHELL_VERDICT" > "$HMU_RUN_VERDICT"';
const FAMILIES: [string, string, () => string[], string | undefined][] = [
  ["plain", "a plain program", () => ["sh", "-c", PLAIN], undefined],
  [
    "claude",
    "Claude stream-json",
    () => [named("claude"), "--output-format", "stream-json"],
    undefined,
  ],
  ["codex", "Codex exec --json", () => [named("codex"), "exec", "--json"], undefined],
  ["acp", "an ACP agent", () => [process.execPath, FIXTURE, "content"], "acp"],
];

// The manual launch: a shell in an ordinary checkout of the head, the tool started there.
await git(d, ["clone", "--quiet", "--", url, manual]);
await git(manual, ["checkout", "--quiet", head]);
process.env.FAKETOOL_TAG = "manual";
for (const m of ["env", "net"]) {
  // Asynchronous: the endpoint is served by this process.
  const p = Bun.spawn(["sh", "-c", `cd "$MANUAL" && faketool ${m}`], {
    env: { ...process.env, MANUAL: manual },
    stderr: "pipe",
  });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`the manual launch of the tool failed: ${err}`);
}
const read = (name: string) => JSON.parse(readFileSync(join(rec, `${name}.json`), "utf8"));
const byHand = read("manual-env");

/** The names whose values differ between two environments (a shell's and this test's own bookkeeping aside). */
const SHELL = new Set(["PWD", "OLDPWD", "SHLVL", "_", "MANUAL"]);
function differing(a: Record<string, string>, b: Record<string, string>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => a[k] !== b[k] && !SHELL.has(k))
    .sort();
}

describe("the manual launch the review is compared with", () => {
  test("its tool sees the shell's variables and reaches the endpoint", () => {
    expect(byHand.env.HOME).toBe(TOOL_ENV.HOME);
    expect(byHand.env.XDG_CONFIG_HOME).toBe(TOOL_ENV.XDG_CONFIG_HOME);
    expect(read("manual-net").body).toBe("pong");
  });
});

describe.each(FAMILIES)("a review Run of %s agent (%s)", (key, _name, argv, protocol) => {
  const seen: Seen[] = [];
  const state = join(d, `state-${key}`);

  test("the review ends with its verdict", async () => {
    process.env.FAKETOOL_TAG = key;
    const end = await reviewRun(job(argv(), protocol, seen, state));
    expect(end.verdict.criteria[0]?.outcome).toBe("met");
  }, 60_000);

  test("the tool is found through PATH and sees HOME, PATH, XDG and its variables as by hand", () => {
    const got = read(`${key}-env`);
    for (const k of Object.keys(TOOL_ENV)) expect(got.env[k]).toBe(byHand.env[k]);
    expect(got.env.HOME).toBe(TOOL_ENV.HOME);
    expect(got.env.XDG_CONFIG_HOME).toBe(TOOL_ENV.XDG_CONFIG_HOME);
    expect(got.env.PATH).toBe(byHand.env.PATH);
    expect(got.env.PATH.startsWith(`${bin}:`)).toBe(true);
    expect(got.env.FAKETOOL_PROFILE).toBe("synthetic-profile");
  });

  test("its whole environment differs from the manual one only by what the Run adds or removes on purpose", () => {
    const got = read(`${key}-env`);
    const diff = differing(byHand.all, got.all);
    // The Run's own inputs (HMU_*, the worker's removed, the Run's added), its temporary
    // folder and this test's tag: nothing else (no proxy, XDG, locale or tool variable).
    const intended = (k: string) => k.startsWith("HMU_") || k === "TMPDIR" || k === "FAKETOOL_TAG";
    expect(diff.filter((k) => !intended(k))).toEqual([]);
    expect(diff).toContain("HMU_TOKEN");
    expect(Object.keys(got.all).filter((k) => k === "HMU_CONFIG_DIR" || k === "HMU_TOKEN")).toEqual(
      [],
    );
  });

  test("it runs in the review checkout, a repository at the head", () => {
    const got = read(`${key}-env`);
    expect(got.cwd.endsWith("/review/tree")).toBe(true);
    expect(got.inside).toBe("true");
    expect(got.status).toBe("");
  });

  test("the network tool reaches the local endpoint", () => {
    expect(read(`${key}-net`).body).toBe("pong");
    expect(hits).toContain(key);
  });

  test("the launch keeps its isolation: a temporary folder of the Run, not the shell's", () => {
    const got = read(`${key}-env`);
    expect(got.env.TMPDIR).toBe(join(dirname(got.cwd), "tmp"));
    expect(got.env.TMPDIR).not.toBe(saved.TMPDIR);
  });

  test("a failing tool's stdout and stderr are in the Run journal, without the secret", () => {
    const text = JSON.stringify(seen);
    expect(text).not.toContain(SECRET);
    if (key === "plain") return;
    const out = seen.filter((e) => e.title === "faketool fail").at(-1)?.output ?? "";
    expect(out).toContain("faketool: the endpoint refused the call");
    expect(out).toContain("faketool: sign-in refused, SERVICE_TOKEN=***");
  });
});

// An ACP agent whose sandbox is its session mode, as an adapter's is: in its
// default mode the operating system refuses its commands the network; the mode
// the owner's role policy names opens it. The agent is one of the machine's catalog.
const OPEN = "agent-full-access";
const MODES = `default,${OPEN}`;
const acpEnv = (tag: string, modes: string) => ({
  FAKETOOL_TAG: tag,
  FIXTURE_ACP_MODES: modes,
  FIXTURE_ACP_OPEN: OPEN,
  FIXTURE_ACP_LOG: join(rec, `${tag}-acp.jsonl`),
});
const reached = (tag: string) => existsSync(join(rec, `${tag}-net.json`));
/** The session settings an agent was sent, as [category-id, value]. */
const sent = (tag: string) =>
  readFileSync(join(rec, `${tag}-acp.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((m) => m.method === "session/set_config_option")
    .map((m) => [m.params.configId, m.params.value]);

/** The agent started by hand in the checkout: a person's client sets `mode` (or leaves the default). */
async function byHandAcp(tag: string, mode?: string): Promise<void> {
  const p = Bun.spawn([process.execPath, FIXTURE, "content"], {
    cwd: manual,
    env: { ...process.env, ...acpEnv(tag, MODES) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = p.stdout.getReader();
  let buf = "";
  const line = async (): Promise<string> => {
    while (!buf.includes("\n")) {
      const r = await out.read();
      if (r.done) throw new Error("the agent closed its output");
      buf += new TextDecoder().decode(r.value);
    }
    const [first = "", ...rest] = buf.split("\n");
    buf = rest.join("\n");
    return first;
  };
  let id = 0;
  const call = async (method: string, params: unknown) => {
    id += 1;
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    await p.stdin.flush();
    for (;;) {
      const m = JSON.parse(await line());
      if (m.id === id) return m.result;
    }
  };
  await call("initialize", { protocolVersion: 1 });
  await call("session/new", { cwd: manual, mcpServers: [] });
  if (mode !== undefined)
    await call("session/set_config_option", { sessionId: "S1", configId: "mode", value: mode });
  await call("session/prompt", { sessionId: "S1", prompt: [{ type: "text", text: "go" }] });
  p.kill();
}

describe.skipIf(!canDenyNetwork())(
  "a review Run of an ACP catalog agent whose sandbox is its session mode",
  () => {
    async function review(tag: string, modes: string, agent: Agent) {
      Object.assign(process.env, acpEnv(tag, modes));
      try {
        const argv = [process.execPath, FIXTURE, "content"];
        return await reviewRun(job(argv, "acp", [], join(d, `state-${tag}`), agent));
      } finally {
        for (const k of Object.keys(acpEnv(tag, modes))) delete process.env[k];
      }
    }

    test("by hand, the sandbox is real: its default mode cannot connect, the open mode does", async () => {
      await byHandAcp("by-hand-closed");
      await byHandAcp("by-hand-open", OPEN);
      expect(reached("by-hand-closed")).toBe(false);
      expect(read("by-hand-open-net").body).toBe("pong");
      expect(hits).toContain("by-hand-open");
      expect(sent("by-hand-closed")).toEqual([]);
      expect(sent("by-hand-open")).toEqual([["mode", OPEN]]);
    }, 60_000);

    test("the review launch sends the agent the role's mode as by hand, and its tool connects", async () => {
      const end = await review("open", MODES, { catalog: true, role: { mode: OPEN } });
      expect(end.verdict.criteria[0]?.outcome).toBe("met");
      expect(sent("open")).toEqual(sent("by-hand-open"));
      expect(read("open-net").body).toBe("pong");
      expect(hits).toContain("open");
    }, 60_000);

    test("left in its default mode the agent keeps its sandbox: the tool cannot connect", async () => {
      const end = await review("closed", MODES, { catalog: true });
      expect(end.verdict.criteria[0]?.outcome).toBe("met");
      expect(sent("closed")).toEqual(sent("by-hand-closed"));
      expect(reached("closed")).toBe(false);
      expect(hits).not.toContain("closed");
    }, 60_000);

    test("an agent that does not offer the role's mode keeps its own and the Run goes on", async () => {
      const role = { mode: OPEN };
      // One that offers other modes stays in its sandbox; one with no modes has none to keep.
      const other = await review("other", "default,read-only", { catalog: true, role });
      expect(other.verdict.criteria[0]?.outcome).toBe("met");
      expect(reached("other")).toBe(false);
      const none = await review("none", "", { catalog: true, role });
      expect(none.verdict.criteria[0]?.outcome).toBe("met");
    }, 60_000);

    test("a role's own command, not the catalog's, still needs the mode it names", async () => {
      await expect(review("own", "", { role: { mode: OPEN } })).rejects.toThrow(/mode/);
    }, 60_000);
  },
);

describe("the store after the reviews", () => {
  test("the candidate and its head commit are unchanged", async () => {
    expect(await git(url, ["rev-parse", "refs/heads/main"])).toBe(head);
    expect(await git(url, ["branch", "--list"])).toBe("* main");
  });
});
