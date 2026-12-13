/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's chat answers and connection checks (crates/hmu/src/worker_chat.rs
// and worker_check.rs). A chat message is answered only through an agent of
// the machine's catalog whose command is allowed here, over ACP, in a
// private temporary folder; never through the recipe's own command. A check
// starts the agent's command (the one the web asked about, allowed here) in
// an empty folder, opens one ACP session, never prompts, and reads what it
// offers or a plain reason.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, segment } from "@hitmeup/client";
import {
  type CheckResult,
  commandDigest,
  type Effort,
  MODELS_MAX,
  maskRegistered,
  modelId,
  type Reason,
  textLine,
} from "@hitmeup/proto";
import type { BeforeAgent } from "./agent-key-process.ts";
import type { HostConfig } from "./host-config.ts";
import type { RunOut } from "./host-reply.ts";
import { childEnv, killGroup } from "./host-run.ts";
import type { Stop } from "./host-stop.ts";
import { RefusedError, startedWith } from "./route.ts";
import { chooseChat } from "./route-catalog.ts";
import { after } from "./route-limits.ts";
import { type Seen, save as saveWeek } from "./route-quota.ts";
import { Feed } from "./run-activity.ts";
import { Peer, runAcp } from "./runner-acp.ts";
import { activeCatalog, agentOf, forCheck, loadCatalog, refresh, still } from "./worker-catalog.ts";
import { CHAT_CLEANUP_PENDING, keyedChat } from "./worker-chat-key.ts";
import { loadPolicy } from "./worker-policy.ts";

/** A new private temporary folder (0700, with `tmp` in it); call `drop` when done. */
export function workFolder(): { dir: string; drop: () => void } {
  const root = join(tmpdir(), `hmu-chat-${randomBytes(16).toString("hex")}`);
  mkdirSync(root, { mode: 0o700 });
  const dir = realpathSync(root);
  mkdirSync(join(dir, "tmp"));
  const drop = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // What a program left that cannot be removed fails nothing (as Rust's Work::drop).
    }
  };
  return { dir, drop };
}

const UNCATALOGUED =
  "this machine has no agent catalog yet, and its Runs start only agents of it: add one in Settings → Agents, or let the next pass of `hmu worker run` bring the recipes' providers into it";

/**
 * One chat answer of the worker's chat role, through the catalog's chosen
 * agent; in `cwd` when given (a new project's intake reads a clone there),
 * else in an empty private folder.
 */
export async function chatRun(
  config: string,
  cfg: Pick<HostConfig, "timeout_s" | "max_output_bytes">,
  prompt: string,
  cancel: Promise<string>,
  v: (k: string) => string | undefined,
  cwd?: string,
  /** Told the agent, model and effort chosen, as the Runs log them ("codex gpt-… effort …"). */
  onChosen?: (started: string) => void,
): Promise<RunOut> {
  const c = activeCatalog(config);
  if (c === undefined) return { text: "", failed: UNCATALOGUED };
  // Cancelled while the chooser answered: no agent is started after it.
  let cancelled: string | undefined;
  void cancel.then((why) => {
    cancelled = why;
  });
  let chosen: Awaited<ReturnType<typeof chooseChat>>;
  try {
    chosen = await chooseChat(config, c, prompt, v, Date.now());
  } catch (e) {
    return { text: "", failed: e instanceof RefusedError ? e.refused.said : (e as Error).message };
  }
  const work = workFolder();
  try {
    if (cancelled !== undefined) return { text: "", failed: cancelled };
    if (chosen.agent === undefined || chosen.want === undefined)
      return { text: "", failed: "the chooser named no agent for chat" };
    try {
      still(config, chosen.agent, chosen.argv);
    } catch (e) {
      return { text: "", failed: (e as Error).message };
    }
    if (chosen.key !== undefined && cwd !== undefined)
      return { text: "", failed: "API-key agents are unavailable for chat in a project checkout" };
    const week: { seen?: Seen } = {};
    const claude: { seen?: Seen } = {};
    const want = chosen.want;
    let feed: Feed | undefined;
    const run = (at: string, set: [string, string][], gate?: BeforeAgent) => {
      feed = new Feed("acp", at);
      try {
        if (chosen.route !== undefined) onChosen?.(startedWith(chosen.route));
      } catch {}
      return runAcp(
        chosen.argv,
        set,
        { cwd: at, prompt, want, options: {}, feed, week, claude },
        cfg.timeout_s * 1000,
        cancel,
        undefined,
        gate,
      );
    };
    const result =
      chosen.key === undefined
        ? { done: await run(cwd ?? work.dir, [["TMPDIR", join(work.dir, "tmp")]]), clean: true }
        : await keyedChat(config, chosen.key, chosen.argv, run);
    if ("refused" in result) return { text: "", failed: result.refused };
    if (chosen.key === undefined) {
      if (claude.seen !== undefined) saveWeek(config, "claude", claude.seen);
      await after(config, chosen.argv, week.seen, v);
    }
    if (!result.done.ok())
      return { text: "", failed: result.done.stopped ?? "The chat agent failed." };
    if (!result.clean) return { text: "", failed: CHAT_CLEANUP_PENDING };
    const text = maskRegistered(feed?.lastMessage ?? "");
    if (Buffer.byteLength(text) > cfg.max_output_bytes)
      return { text: "", failed: `the chat agent wrote more than ${cfg.max_output_bytes} bytes` };
    return { text: text.trim() };
  } finally {
    chosen.release?.();
    work.drop();
  }
}

// Connection checks.

/** How long an agent has to answer a check (ms). */
export const CHECK_LIMIT_MS = 60_000;

/** How long a check's result waits for the server (ms). */
const REPORT_MS = 10_000;

const not = (reason: Reason): CheckResult => ({ answered: false, models: [], efforts: [], reason });

/** Why a program could not start, from its spawn error code. */
function spawnFailure(code: string | undefined): Reason {
  if (code === "ENOENT") return "program_missing";
  if (code === "EACCES") return "not_executable";
  return "other";
}

type J = Record<string, unknown>;
const o = (v: unknown): J =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {};
const arr = (v: unknown) => (Array.isArray(v) ? v : []);

/** The values of the select option of `category` in `options`. */
const values = (options: unknown[], category: string) =>
  options
    .map(o)
    .filter((x) => x.category === category)
    .flatMap((x) => arr(x.options))
    .flatMap((v) => (Array.isArray(o(v).options) ? arr(o(v).options) : [v]))
    .map(o);

const FAMILIES = ["opus", "sonnet", "haiku", "default"];

/** A versioned model name (word-hyphen-digits...) written in `text`. */
const VERSIONED = /[A-Za-z][A-Za-z0-9.]*(?:-[A-Za-z0-9.]+)*-\d[A-Za-z0-9.-]*/;

/**
 * The full model name a family alias (opus, sonnet, ...) stands for, when the agent
 * writes it in the option's description or name; nothing when it does not say.
 */
function fullOf(id: string, v: J): string | undefined {
  if (!FAMILIES.includes(id.replace(/\[[^\]]*\]$/, ""))) return undefined;
  for (const text of [v.description, v.name]) {
    if (typeof text !== "string") continue;
    const hit = VERSIONED.exec(text)?.[0].replace(/[.-]+$/, "");
    if (hit !== undefined && hit !== "" && modelId(hit)) return hit;
  }
  return undefined;
}

/** What `initialize` and `session/new` said. */
export function readCheck(init: unknown, session: unknown): CheckResult {
  const options = arr(o(session).configOptions);
  const models: { id: string; name: string; full?: string }[] = [];
  for (const v of values(options, "model")) {
    const id = v.value;
    if (typeof id !== "string" || !modelId(id)) continue;
    if (models.length < MODELS_MAX && !models.some((m) => m.id === id)) {
      const name = typeof v.name === "string" ? v.name.trim() : "";
      const full = fullOf(id, v);
      models.push({ id, name: textLine(name, 120) ? name : "", ...(full ? { full } : {}) });
    }
  }
  const offered = values(options, "thought_level").map((v) => v.value);
  const efforts = (["low", "medium", "high"] as Effort[]).filter((e) => offered.includes(e));
  const r: CheckResult = { answered: true, models, efforts };
  const version = o(o(init).agentInfo).version;
  if (typeof version === "string" && version.trim() !== "" && textLine(version.trim(), 80))
    r.version = version.trim();
  return r;
}

/**
 * Start `argv` in an empty temporary folder, open one ACP session, read it, end its whole
 * group; at once (not answered) when `cancel` resolves first.
 */
export function probe(
  argv: string[],
  limitMs: number,
  cancel?: Promise<unknown>,
): Promise<CheckResult> {
  const [program, ...args] = argv;
  if (program === undefined) return Promise.resolve(not("program_missing"));
  let work: ReturnType<typeof workFolder>;
  try {
    work = workFolder();
  } catch {
    return Promise.resolve(not("other"));
  }
  const cwd = join(work.dir, "cwd");
  mkdirSync(cwd);
  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    const finish = (r: CheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(child.pid);
      work.drop();
      resolve(r);
    };
    const child = spawn(program, args, {
      cwd,
      env: { ...childEnv(), TMPDIR: join(work.dir, "tmp") },
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => finish(not("timeout")), limitMs);
    void cancel?.then(() => finish(not("other")));
    child.on("error", (e: NodeJS.ErrnoException) => finish(not(spawnFailure(e.code))));
    child.on("exit", () => {
      exited = true;
    });
    child.stdin.on("error", () => {});
    const peer = new Peer(
      (line) => child.stdin.write(`${line}\n`),
      () => {},
      () => {
        throw new Error("unsupported");
      },
    );
    child.stdout.on("data", (b: Buffer) => peer.feed(b.toString("utf8")));
    child.stdout.on("close", () => peer.end());
    (async () => {
      const init = await peer.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "hmu" },
      });
      const session = await peer.request("session/new", { cwd, mcpServers: [] });
      return readCheck(init, session);
    })().then(finish, async () => {
      // Ended by itself when the talk broke: it exited early rather than not answering.
      await Bun.sleep(500);
      finish(not(exited ? "crashed" : "no_acp_answer"));
    });
  });
}

/** Check agent `agent` (its command at `digest`) with the kept catalog and the approvals here. */
export async function check(
  config: string,
  agent: string,
  digest: string,
  limitMs = CHECK_LIMIT_MS,
  cancel?: Promise<unknown>,
): Promise<CheckResult> {
  let c: ReturnType<typeof loadCatalog>;
  let trust: ReturnType<typeof loadPolicy>["trust"];
  try {
    c = loadCatalog(config);
    trust = loadPolicy(config).trust;
  } catch {
    return not("other");
  }
  if (c === undefined || !/^[0-9a-fA-F]{64}$/.test(digest)) return not("other");
  const argv = forCheck(c, trust, agent, digest);
  return typeof argv === "string" ? not(argv) : probe(argv, limitMs, cancel);
}

/** `hmu worker check NAME`: the catalog agent NAME as it is now; the result. */
export async function checkByName(
  config: string,
  c: Client | undefined,
  name: string,
): Promise<CheckResult> {
  if (c !== undefined) await refresh(c, config);
  const kept = loadCatalog(config);
  if (kept === undefined) throw new Error("This machine keeps no agent catalog.");
  const a = agentOf(kept, name);
  if (a === undefined) throw new Error(`This machine's agent catalog has no agent \`${name}\`.`);
  return check(config, a.name, commandDigest(a.command, a.name));
}

/**
 * Answer the checks the server holds for this machine, one at a time; how
 * many. Once `stop` takes no new work (the worker's drain), no check is taken
 * and no probe starts, and a probe that runs is ended at once and not
 * reported: a check taken but not answered is left to the server, which ends
 * it unanswered.
 */
export async function serveChecks(c: Client, config: string, stop?: Stop): Promise<number> {
  // A drain or a stop: the probe that runs ends at once.
  let end: () => void = () => {};
  const halt = new Promise<void>((r) => {
    end = r;
  });
  const offs = stop === undefined ? [] : [stop.onDrain(end), stop.onStop(end)];
  try {
    return await answerChecks(c, config, halt, stop);
  } finally {
    for (const off of offs) off();
  }
}

const HALTED = Symbol("halted");

/** serveChecks with `halt`, which ends the probe that runs. */
async function answerChecks(
  c: Client,
  config: string,
  halt: Promise<void>,
  stop?: Stop,
): Promise<number> {
  let done = 0;
  // A drain or a stop ends the lane at once, also while it waits for the server (the take, the
  // catalog): the request is let go, and what it brings later is not used.
  const halted = halt.then(() => HALTED);
  for (;;) {
    if (stop?.noNewWork) return done;
    const call = c.call("POST", "/v1/worker/agent-checks/take", { body: {} });
    // A request let go may still fail later: nobody waits for it.
    call.catch(() => {});
    const answer = await Promise.race([call, halted]);
    if (answer === HALTED) return done;
    const ch = o(o(answer).check);
    if (typeof ch.id !== "string" || typeof ch.agent !== "string" || typeof ch.digest !== "string")
      return done;
    const fresh = refresh(c, config);
    fresh.catch(() => {});
    if ((await Promise.race([fresh, halted])) === HALTED) return done;
    if (stop?.noNewWork) return done;
    const result = await check(config, ch.agent, ch.digest, CHECK_LIMIT_MS, halt);
    if (stop?.noNewWork) return done;
    // A check the server dropped meanwhile (the command changed) is gone. Its report waits
    // for the server only a while.
    await c
      .call("PUT", `/v1/worker/agent-checks/${segment(ch.id)}`, {
        body: result,
        timeoutMs: REPORT_MS,
      })
      .catch(() => {});
    done += 1;
  }
}
