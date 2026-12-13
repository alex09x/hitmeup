/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An ACP v1 agent (claude-agent-acp, codex-acp) as a Run's program
// (crates/hmu/src/runner_acp.rs and runner_acp_config.rs): one session in
// the Run's checkout, set to the routed model and effort and the owner's
// options, one prompt, its updates into the activity list. JSON-RPC 2.0, one
// message per line, on the program's standard streams. A permission request
// is refused and shown; nothing is granted silently.

import { spawn } from "node:child_process";
import { agentCommand, type BeforeAgent, openAgentGate } from "./agent-key-process.ts";
import { childEnv, killGroup, stopGroup } from "./host-run.ts";
import {
  claudeErrorWeek,
  claudeWeek,
  providerWeek,
  type Seen,
  snapshotWeek,
} from "./route-quota.ts";
import { quotaErrorWeek } from "./route-quota-limit.ts";
import type { Feed } from "./run-activity.ts";
import { acpEnd, STREAMS_CLOSED } from "./runner-acp-error.ts";
import { collectStderr, STDERR_WAIT_MS } from "./runner-acp-stderr.ts";
import { Done } from "./runner-exec.ts";

/** The routed model (names in order of preference) and effort. */
export interface Want {
  model: string[];
  effort?: string;
}

/** What to do with one category of the agent's options. */
export type Pick =
  | { kind: "absent" }
  | { kind: "missing"; offered: string[] }
  | { kind: "set"; id: string; value: string };

type J = Record<string, unknown>;
const o = (v: unknown): J =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {};
const arr = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);

/** In `options`, the select option of `category` and the value one of `want` names (id or name, case aside). */
export function pick(options: unknown[], category: string, want: string[]): Pick {
  const opt = options.map(o).find((x) => x.category === category && Array.isArray(x.options));
  if (opt === undefined) return { kind: "absent" };
  // Grouped values: each group has its own `options`.
  const values = arr(opt.options)
    .flatMap((v) => (Array.isArray(o(v).options) ? arr(o(v).options) : [v]))
    .map(o);
  const named = (v: J, w: string) =>
    [v.value, v.name].some((s) => typeof s === "string" && s.toLowerCase() === w.toLowerCase());
  for (const w of want) {
    const v = values.find((x) => named(x, w));
    if (v !== undefined && (typeof opt.id !== "string" || typeof v.value !== "string"))
      throw new Error(`invalid ACP ${category} option`);
    if (v !== undefined && typeof opt.id === "string" && typeof v.value === "string") {
      return { kind: "set", id: opt.id, value: v.value };
    }
  }
  return {
    kind: "missing",
    offered: values.flatMap((v) => (typeof v.value === "string" ? [v.value] : [])),
  };
}

/**
 * Called when a turn ends normally with the turn's last message: the next
 * prompt to send in the same session, or undefined to end the session.
 */
export type Follow = (said: string) => Promise<string | undefined>;

/** One session: where, what to ask, the routed model and effort, and where its updates go. */
export interface Session {
  cwd: string;
  prompt: string;
  /** Another prompt in the same session after a turn, when this gives one. */
  follow?: Follow;
  want?: Want;
  /** The `_meta` of `session/new`, as the machine owner wrote it. */
  meta?: Record<string, unknown>;
  /** Session options the owner set, by ACP category. */
  options: Record<string, string>;
  /** Categories of `options` set only when the agent offers them; else its own value stays. */
  soft?: string[];
  feed: Feed;
  /** The last week the agent reported of its provider account. */
  week: { seen?: Seen; standard?: boolean };
  /** The last week Claude's own payload carried. */
  claude: { seen?: Seen };
  /** The provider of the Run, which pool of `quota/status_update` is read. */
  provider?: "codex" | "claude";
}

const now = () => Date.now();

/** A JSON-RPC peer on a line stream. */
export class Peer {
  #ended = false;
  #next = 1;
  readonly #waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: J) => void }>();
  #buf = "";
  closed: Promise<void>;
  #close = () => {};

  constructor(
    private readonly write: (line: string) => void,
    private readonly onNotify: (method: string, params: unknown) => void,
    private readonly onRequest: (method: string, params: unknown) => unknown,
  ) {
    this.closed = new Promise((r) => {
      this.#close = r;
    });
  }

  feed(chunk: string): void {
    this.#buf += chunk;
    let i = this.#buf.indexOf("\n");
    while (i >= 0) {
      const line = this.#buf.slice(0, i).trim();
      this.#buf = this.#buf.slice(i + 1);
      if (line !== "") this.#message(line);
      i = this.#buf.indexOf("\n");
    }
  }

  end(): void {
    this.#ended = true;
    for (const w of this.#waiting.values()) w.fail(STREAMS_CLOSED);
    this.#waiting.clear();
    this.#close();
  }

  #message(line: string): void {
    let m: J;
    try {
      m = o(JSON.parse(line));
    } catch {
      return;
    }
    if (typeof m.method === "string") {
      if (m.id === undefined) {
        this.onNotify(m.method, m.params);
        return;
      }
      let result: unknown;
      let error: J | undefined;
      try {
        result = this.onRequest(m.method, m.params);
      } catch {
        error = { code: -32601, message: `${m.method} is not supported` };
      }
      this.write(
        JSON.stringify(
          error ? { jsonrpc: "2.0", id: m.id, error } : { jsonrpc: "2.0", id: m.id, result },
        ),
      );
      return;
    }
    const w = typeof m.id === "number" ? this.#waiting.get(m.id) : undefined;
    if (w === undefined) return;
    this.#waiting.delete(m.id as number);
    if (m.error !== undefined) w.fail(o(m.error));
    else w.ok(m.result);
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#ended) return Promise.reject(STREAMS_CLOSED);
    const id = this.#next++;
    return new Promise((ok, fail) => {
      this.#waiting.set(id, { ok, fail });
      this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }
}

/** How a session ended: the turn's stop reason, or a value the agent does not offer. */
type Ended = { turn: string } | { notOffered: string };

async function configure(
  peer: Peer,
  sessionId: string,
  options: unknown[],
  s: Session,
): Promise<string | undefined> {
  const wanted: [string, string, string[], boolean][] = [
    ["model", "model", s.want?.model ?? [], false],
    ["thought_level", "effort", s.want?.effort !== undefined ? [s.want.effort] : [], false],
  ];
  for (const [category, value] of Object.entries(s.options))
    wanted.push([category, category, [value], true]);
  for (const [category, what, names, required] of wanted) {
    const first = names[0];
    if (first === undefined) continue;
    const p = pick(options, category, names);
    let note: string;
    if (p.kind === "set") {
      await peer.request("session/set_config_option", {
        sessionId,
        configId: p.id,
        value: p.value,
      });
      note = `${what} set to ${p.value}`;
    } else if (required && s.soft?.includes(category)) {
      // The role's value was written for another agent: this one keeps its own.
      note =
        p.kind === "missing"
          ? `the agent offers no ${what} ${first}; its own ${what} stays`
          : `the agent has no ${what} setting; its own stays`;
    } else if (p.kind === "missing") {
      const label = required && category === "model" ? "configured model" : what;
      return `the agent offers no ${label} ${first} (it offers ${p.offered.join(", ")})`;
    } else if (required) {
      return `the agent has no ${what} setting`;
    } else {
      note = `the agent has no ${what} setting; its default ran`;
    }
    s.feed.note("other", note, undefined, now());
  }
  return undefined;
}

async function session(
  peer: Peer,
  s: Session,
  progress: { prompting: boolean; worked: boolean },
): Promise<Ended> {
  await peer.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "hmu" },
  });
  const made = o(
    await peer.request("session/new", {
      cwd: s.cwd,
      mcpServers: [],
      ...(s.meta ? { _meta: s.meta } : {}),
    }),
  );
  const sessionId = String(made.sessionId ?? "");
  const why = await configure(peer, sessionId, arr(made.configOptions), s);
  if (why !== undefined) return { notOffered: why };
  progress.prompting = true;
  try {
    let text = s.prompt;
    for (;;) {
      s.feed.lastMessage = undefined;
      const done = o(
        await peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
      );
      const turn = typeof done.stopReason === "string" ? done.stopReason : "unknown";
      if (turn === "end_turn") progress.worked = true;
      if (turn !== "end_turn" || s.follow === undefined) return { turn };
      s.feed.flush(now());
      const next = await s.follow(s.feed.lastMessage ?? "");
      if (next === undefined) return { turn };
      text = next;
    }
  } catch (e) {
    // A turn refused for a limit carries the week in its error.
    const w = claudeErrorWeek(o(e).data, now());
    if (w !== undefined && !s.week.standard) s.claude.seen = w;
    // The quota code (-32003) says it is exhausted until its resetsAt.
    const x = quotaErrorWeek(e, now());
    if (x !== undefined) {
      s.week.seen = x;
      s.week.standard = true;
      delete s.claude.seen;
    }
    throw e;
  }
}

/** Start `argv` (an ACP agent) in the session's folder as the owner's local program, until it ends or `limitMs`. */
export function runAcp(
  argv: string[],
  set: [string, string][],
  s: Session,
  limitMs: number,
  cancel: Promise<string>,
  /** Whether a cancel stops the group cleanly (TERM, then KILL) and waits for it: a preserve. */
  gentle?: () => boolean,
  beforeAgent?: BeforeAgent,
): Promise<Done> {
  const started = performance.now();
  const secs = () => (performance.now() - started) / 1000;
  const stopped = (why: string) => new Done(undefined, "", "", why, secs());
  const [program, ...args] = argv;
  if (program === undefined) return Promise.resolve(stopped("no program to run"));
  const env = childEnv();
  for (const [k, v] of set) env[k] = v;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (d: Done) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The adapter stays up after a turn: the session is over, so is it.
      killGroup(child.pid);
      s.feed.flush(now());
      resolve(d.masked());
    };
    const gate = agentCommand(program, args, beforeAgent);
    const child = spawn(...gate.command, {
      cwd: s.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(
      () =>
        finish(
          stopped(`${program} ran longer than ${Math.floor(limitMs / 1000)} s and was stopped`),
        ),
      limitMs,
    );
    child.on("error", (e) => {
      const why = `cannot start ${program}: ${e.message}`;
      finish(new Done(undefined, "", "", why, secs(), undefined, why));
    });
    child.stdin.on("error", () => {});
    const opened =
      beforeAgent === undefined ? Promise.resolve(undefined) : openAgentGate(child, beforeAgent);
    const stderr = collectStderr(child.stderr);
    // A gentle cancel ends only once the whole group is gone; the session's own end waits for it.
    let halting = false;
    cancel.then((why) => {
      if (gentle?.() !== true) return finish(stopped(why));
      halting = true;
      void stopGroup(child.pid).then(() => finish(stopped(why)));
    });
    const progress = { prompting: false, worked: false };
    const peer = new Peer(
      (line) => child.stdin.write(`${line}\n`),
      (method, params) => {
        if (method === "session/update") {
          const u = o(params).update;
          if (
            progress.prompting &&
            /^(?:agent_(?:message|thought)_chunk|tool_call(?:_update)?|plan)$/.test(
              String(o(u).sessionUpdate),
            )
          )
            progress.worked = true;
          const w = claudeWeek(o(o(u)._meta)["_claude/rateLimit"], now());
          if (w !== undefined && !s.week.standard) s.claude.seen = w;
          s.feed.update(u, now());
        } else if (method === "quota/status_update") {
          // The standard method wins over the older ones, whichever arrives first.
          const w = s.provider === undefined ? undefined : providerWeek(params, s.provider, now());
          if (w !== undefined) {
            s.week.seen = w;
            s.week.standard = true;
            delete s.claude.seen;
          }
        } else if (method === "_quota/update") {
          const w = snapshotWeek(params, now());
          if (w !== undefined && !s.week.standard) s.week.seen = w;
        }
      },
      (method, params) => {
        if (method !== "session/request_permission") throw new Error("unsupported");
        const title = o(o(params).toolCall).title;
        s.feed.flush(now());
        s.feed.note(
          "other",
          `permission refused: ${typeof title === "string" ? title : "a tool call"}`,
          "failed",
          now(),
        );
        return { outcome: { outcome: "cancelled" } };
      },
    );
    child.stdout.on("data", (b: Buffer) => peer.feed(b.toString("utf8")));
    child.stdout.on("close", () => peer.end());
    // However the session ends, stop the adapter first (it stays up after its
    // turn and would keep stderr open), then wait for stderr to close (a few
    // seconds at most) and build Done from what it wrote. finish() kills the
    // group again; that is harmless.
    const ending = (build: () => Done) => {
      if (halting) return;
      killGroup(child.pid);
      return stderr.settled(STDERR_WAIT_MS).then(() => finish(build()));
    };
    opened
      .then((why) => {
        if (settled) return;
        if (why !== undefined) {
          finish(new Done(undefined, "", "", why, secs(), undefined, why));
          return;
        }
        return session(peer, s, progress);
      })
      .then(
        (ended) =>
          ended === undefined
            ? undefined
            : ending(() => {
                if ("notOffered" in ended) return stopped(ended.notOffered);
                if (ended.turn === "end_turn")
                  return new Done(0, "", stderr.text(), undefined, secs());
                return stopped(`the agent stopped its turn: ${ended.turn}`);
              }),
        (e) =>
          ending(() => {
            const text = stderr.text();
            if (!gate.failed(text)) return acpEnd(e, text, secs(), progress);
            const why = `cannot start ${program}`;
            return new Done(undefined, "", "", why, secs(), undefined, why);
          }),
      );
  });
}
