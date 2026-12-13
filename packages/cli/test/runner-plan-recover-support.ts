/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Planning Runs (shape, lead, coordinator job) handed over, preserved and
// carried over between workers of one machine: a Runner of the Coordinator
// over a fake server that records every call and says a Run is gone when the
// test wants it to, agent programs the test rewrites between phases, and the
// handover of a running agent by its worker (Stop.handOver): the agent runs on
// detached in its scope, named by a handover record, and the worker lets it go.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import type { Env } from "../src/env.ts";
import { Stop } from "../src/host-stop.ts";
import { Runner } from "../src/runner.ts";
import type { RunnerConfig } from "../src/runner-config.ts";
import { type Handover, RECORD_FILE, readRecord } from "../src/runner-handover.ts";
import { runDir } from "../src/runner-place.ts";
import * as kept from "../src/runner-state.ts";
import { salvageRoot } from "../src/salvage.ts";
import { within } from "../src/worker-scope.ts";
import { cfgFor, root } from "./runner-end-kinds-support.ts";
import { configureSalvage } from "./runner-support.ts";

type Json = Record<string, unknown>;

export const until = async (f: () => boolean, ms = 30_000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error("never happened");
    await Bun.sleep(25);
  }
};

/** Whether process `pid` is still there. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Process groups of the agents the tests started: killed when a test ends. */
const groups: number[] = [];

export function killAll(): void {
  for (const g of groups.splice(0)) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
}

/** One call the fake server got. */
export interface Call {
  method: string;
  path: string;
  body: Json;
}

/** The machine of a test: its state, its agent program, and the fake server. */
export interface Machine {
  /** The test's own folder (markers the agents leave). */
  dir: string;
  state: string;
  configDir: string;
  /** The agent program every Runner of the test starts. */
  bin: string;
  calls: Call[];
  /**
   * The server's code for a renewal now (the Run is gone), or undefined:
   * renewed; a promise answers when it settles (a rejection: no answer).
   */
  gone: () => string | undefined | Promise<string | undefined>;
  /** The server's code for the end `body` now (the claim is gone), or undefined: taken. */
  endGone: (body: Json) => string | undefined;
  /** The answers of the coordinator job claims, in order; then no job. */
  claims: Json[];
  /** What the Runners said. */
  said: string[];
  /** Whether the agent program speaks ACP. */
  acp: boolean;
}

let n = 0;

/** A fresh machine whose agent program is `body` (a shell script; ACP: a wrapper's variables). */
export function machine(o: { acp?: boolean } = {}): Machine {
  const dir = join(root, `plan${n++}`);
  const state = join(dir, "state");
  const configDir = join(dir, "config");
  mkdirSync(state, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  configureSalvage(configDir);
  return {
    dir,
    state,
    configDir,
    bin: join(dir, "agent.sh"),
    calls: [],
    gone: () => undefined,
    endGone: () => undefined,
    claims: [],
    said: [],
    acp: o.acp === true,
  };
}

/** Make the agent program of `m` run `body` (sh); the prompt it got goes to `<dir>/<tag>-prompt`. */
export function program(m: Machine, tag: string, body: string): void {
  const text = [
    "#!/bin/sh",
    `echo ${tag} >> '${m.dir}/starts'`,
    `pwd -P > '${m.dir}/${tag}-cwd'`,
    `for a in "$@"; do last="$a"; done; printf '%s' "$last" > '${m.dir}/${tag}-prompt'`,
    body,
    "",
  ].join("\n");
  writeFileSync(m.bin, text, { mode: 0o755 });
}

/**
 * Make the agent program of `m` the fixture ACP agent: it runs `work` (sh) in
 * its session folder, and holds after it when `hold`; its whole prompt goes to
 * `<dir>/<tag>-prompt` and what the client said to `<dir>/<tag>-acp.jsonl`.
 */
export function acpProgram(m: Machine, tag: string, work: string, hold = false): void {
  const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");
  const script = join(m.dir, `${tag}-work.sh`);
  writeFileSync(script, `echo ${tag} >> '${m.dir}/starts'\n${work}\n`);
  const vars = [
    `FIXTURE_ACP_${hold ? "HOLD" : "DO"}='sh ${script}'`,
    `FIXTURE_ACP_PROMPT_FILE='${m.dir}/${tag}-prompt'`,
    `FIXTURE_ACP_LOG='${m.dir}/${tag}-acp.jsonl'`,
    "FIXTURE_ACP_NO_OPTIONS=1",
  ].join(" ");
  writeFileSync(m.bin, `#!/bin/sh\n${vars} exec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
}

/** The text of file `name` in the test folder of `m`, or undefined. */
export function said(m: Machine, name: string): string | undefined {
  const path = join(m.dir, name);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** How many times the agent program of `m` started. */
export const starts = (m: Machine) => (said(m, "starts") ?? "").split("\n").filter(Boolean);

/** The server's answer that a renewal of a Run of `kind` finds it gone. */
const goneError = (code: string) =>
  ClientError.fromServer({
    code,
    message: "the claim is not this one's",
    hint: null,
    retryable: false,
    refetch: false,
    retry_after_s: null,
    docs: null,
    status: code === "address.not_found" ? 404 : 409,
  });

/** The fake server of `m`. */
function client(m: Machine) {
  return {
    call: async (method: string, path: string, o?: { body?: unknown }) => {
      m.calls.push({ method, path, body: (o?.body ?? {}) as Json });
      if (path.endsWith("/renew")) {
        const code = await m.gone();
        if (code !== undefined) throw goneError(code);
        return {};
      }
      if (path.endsWith("/ask-jobs/claim")) return m.claims.shift() ?? { job: null };
      const refused = path.endsWith("/end") ? m.endGone((o?.body ?? {}) as Json) : undefined;
      if (refused !== undefined) throw goneError(refused);
      if (path.endsWith("/end") && path.includes("/lead-runs/")) return { ticket_state: "ready" };
      if (path.endsWith("/end") && path.includes("/shape-runs/"))
        return { request_state: "shaped" };
      return {};
    },
  };
}

/** The ends the server got: [path, body]. */
export const endsOf = (m: Machine): [string, Json][] =>
  m.calls
    .filter((c) => c.method === "POST" && c.path.endsWith("/end"))
    .map((c) => [c.path, c.body]);

/** A worker of `m`: a Runner of the Coordinator, its stop, and its release. */
export interface Worker {
  r: Runner;
  stop: Stop;
  /** Run `f` as this worker's role (its Runs choose its agent program). */
  as: <T>(f: () => Promise<T>) => Promise<T>;
  close: () => void;
}

/** A new worker of `m` (the next one takes over the same state). */
export function worker(m: Machine, choose?: import("../src/route.ts").Router["choose"]): Worker {
  const cfg: RunnerConfig = { ...cfgFor([m.bin], []), ...(m.acp ? { protocol: "acp" } : {}) };
  const env: Env = {
    configDir: m.configDir,
    out: (t) => m.said.push(t.trimEnd()),
    err: (t) => m.said.push(t.trimEnd()),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
    hostname: "box-one",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  const own = {
    key: { project_id: "P1", project: "shop", agent: "coordinator", agent_id: "A" },
    client: client(m),
    fresh: async () => {},
    recover: async () => {},
  };
  const stop = new Stop(false);
  const lock = kept.lockState(m.state);
  const r = new Runner(env, own as never, stop, "shop/coordinator", cfg, m.state, true, lock);
  const slot = {
    agentId: "A",
    policy: join(m.configDir, "policy.json"),
    state: m.state,
    router: {
      choose: choose ?? (async () => ({ argv: [m.bin], acp: m.acp })),
      blocked: async () => undefined,
    },
  };
  return {
    r,
    stop,
    as: (f) => within(slot, f),
    close: () => lock[Symbol.dispose](),
  };
}

/** The one kept record of `m`, if any. */
export const keptOf = (m: Machine): kept.Kept | undefined => kept.all(m.state)[0];

/** The Run folder of Run `id` of repository `repo` on `m`. */
export const folderOf = (m: Machine, repo: string, id: string) => runDir(m.state, repo, id);

/** The salvage folder of `m`. */
export const salvageOf = (m: Machine) => salvageRoot(m.configDir);

/**
 * Take the Run of claim answer `h` on worker `w` and preserve it once
 * `marker` is made in the test folder: what the pass returned.
 */
export async function takeAndPreserve(m: Machine, w: Worker, h: Json, marker: string) {
  const done = w.as(() => w.r.take(h, performance.now(), () => {}));
  await until(() => existsSync(join(m.dir, marker)));
  w.stop.preserve();
  return done;
}

/**
 * The body of an agent program that writes `notes` (sh) first, makes `held`
 * in the test folder, waits there until the test makes `go`, then runs `rest`.
 */
export const gated = (m: Machine, notes: string, rest: string) =>
  [notes, `touch '${m.dir}/held'`, `while [ ! -f '${m.dir}/go' ]; do sleep 0.05; done`, rest].join(
    "\n",
  );

/** Let the gated agent of `m` go on. */
export const go = (m: Machine) => writeFileSync(join(m.dir, "go"), "");

/** The handover record of the agent in scope folder `scope`; its group is killed when the test ends. */
export function recordIn(scope: string): Handover {
  const rec = readRecord(join(scope, "agent", RECORD_FILE));
  if (rec === undefined) throw new Error(`no handover record in ${scope}`);
  groups.push(rec.pgid);
  return rec;
}

/**
 * Hand over what worker `w` runs once `marker` is made in the test folder, as
 * a draining worker does (Stop.handOver): its detached agent runs on and the
 * worker lets it go. `done` is what the worker's work returned.
 */
export async function handOverAt<T>(m: Machine, w: Worker, done: Promise<T>, marker = "held") {
  await until(() => existsSync(join(m.dir, marker)));
  w.stop.handOver();
  const out = await done;
  w.close();
  return out;
}

/** Take the Run of claim answer `h` on worker `w` and hand it over once `marker` is made. */
export const takeAndHandOver = (m: Machine, w: Worker, h: Json, marker = "held") =>
  handOverAt(
    m,
    w,
    w.as(() => w.r.take(h, performance.now(), () => {})),
    marker,
  );
