/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu watch`: the event stream as lines or JSON frames
// (crates/hmu/src/watch.rs).
//
// - Checkpoints: the cursor of every handled frame is saved per consumer:
//   server + canonical principal + the exact subscription. Another account,
//   agent or filter never moves this one's position; one watch at a time owns
//   a checkpoint (a lock file).
// - Reconnects: a dropped connection, a reset, a server that is down or
//   restarting (5xx, 429, refused) is retried with backoff (1 s doubling to
//   30 s) from the last handled cursor; a stream silent past its heartbeats
//   counts as dropped. Auth, config and protocol errors end the watch.
// - As an agent, a refused credential is replaced once per connection: the
//   session another command already renewed, else a new sign-in.

import { join } from "node:path";
import { type Client, ClientError, EventStream, files } from "@hitmeup/client";
import { clientAs } from "./agent.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { api, Failure, fail } from "./failure.ts";
import { printJson, session } from "./io.ts";
import { at, int, type Json, list, maybeStr } from "./json.ts";
import type { FileLock } from "./lock.ts";
import { tryLock } from "./lock.ts";
import { projectNames } from "./messages.ts";
import type { ProjectNames } from "./msgfmt.ts";
import { watchLine } from "./watch-fmt.ts";

export interface WatchArgs {
  inbox?: boolean;
  projects: string[];
  chats: string[];
  /** Stop after this many event frames. */
  count?: number;
  /** Ignore the saved cursor. */
  fresh?: boolean;
  /** Act as this agent (`project/agent`). */
  as?: string;
}

const MAX_BACKOFF_MS = 30_000;

/** 64-bit FNV-1a: a stable short name for a consumer key. */
export function fnv(s: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(s))
    h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h;
}

/** The checkpoint of one consumer: its file, held while this watch runs. */
class Checkpoint {
  private constructor(
    private readonly dir: string,
    private readonly name: string,
    readonly lock: FileLock,
  ) {}

  static open(env: Env, principal: string, items: readonly string[]): Checkpoint {
    const sorted = [...new Set(items)].sort();
    const key = `${principal}|${sorted.join(",")}`;
    const safe = [...principal]
      .map((c) => (/[A-Za-z0-9]/.test(c) ? c : "_"))
      .slice(0, 40)
      .join("");
    const name = `${safe}-${fnv(key).toString(16).padStart(16, "0")}`;
    const dir = join(env.configDir, "cursors");
    let lock: FileLock | undefined;
    try {
      files.createDir(dir);
      lock = tryLock(join(dir, `${name}.lock`));
    } catch (e) {
      throw fail("client.config", (e as Error).message);
    }
    if (!lock) {
      throw fail(
        "client.watch_busy",
        "another `hmu watch` with the same identity and subscription is running",
      );
    }
    return new Checkpoint(dir, name, lock);
  }

  load(): string | undefined {
    try {
      return maybeStr(files.loadJson(this.dir, `${this.name}.json`), "cursor");
    } catch {
      return undefined;
    }
  }

  save(cursor: string): void {
    try {
      files.save(this.dir, `${this.name}.json`, JSON.stringify({ cursor }));
    } catch (e) {
      throw fail("client.config", (e as Error).message);
    }
  }
}

/** How a connection attempt or a stream ended. */
export type End =
  /** Try again after a pause; at least the server's retry_after_s when it gave one. */
  | { kind: "retry"; afterMs?: number }
  /** Connect again at once: the saved position was found after a first subscription. */
  | { kind: "reopen" }
  /** The credential was refused: sign in again (agents, once). */
  | { kind: "auth"; failure: Failure }
  | { kind: "fatal"; failure: Failure };

const retry = (afterS?: number | null): End =>
  afterS === undefined || afterS === null
    ? { kind: "retry" }
    : { kind: "retry", afterMs: afterS * 1000 };

/** Classify an error from opening or reading the stream. */
export function classify(e: unknown): End {
  if (!(e instanceof ClientError)) return { kind: "fatal", failure: api(e) };
  if (e.kind === "transport") return retry();
  if (e.isAuth) return { kind: "auth", failure: Object.assign(api(e), { code: EXIT_AUTH }) };
  const s = e.server;
  if (s && (s.status >= 500 || s.status === 429)) return retry(s.retry_after_s);
  return { kind: "fatal", failure: api(e) };
}

/** A failed sign-in (agents): a server down or busy is retried; a refusal ends the watch. */
export function classifySignin(f: Failure): End {
  if (f.errorCode === "client.transport") return retry();
  const s = f.server;
  if (s && (s.status >= 500 || s.status === 429)) return retry(s.retry_after_s);
  return { kind: "fatal", failure: f };
}

/** An error frame, or a refused subscription. */
export function frameError(f: Json): End {
  const e = at(f, "error");
  const code = maybeStr(e, "code") ?? "client.stream";
  const failure = fail(code, maybeStr(e, "message") ?? "stream error");
  if (code.startsWith("auth."))
    return { kind: "auth", failure: Object.assign(failure, { code: EXIT_AUTH }) };
  const transient =
    at(e, "retryable") === true || code.startsWith("server.") || code.startsWith("rate_limit.");
  if (!transient) return { kind: "fatal", failure };
  const after = int(e, "retry_after_s", -1);
  return retry(after < 0 ? undefined : after);
}

/** Stream deadlines: opening and silence (three heartbeats). */
function deadlines(env: Env): [number, number] {
  const ms = (k: string, d: number) => {
    const v = env.var(k);
    return v !== undefined && /^[0-9]+$/.test(v) ? Number(v) : d;
  };
  return [ms("HMU_STREAM_OPEN_MS", 15_000), ms("HMU_STREAM_IDLE_MS", 45_000)];
}

interface Connected {
  client: Client;
  token: string;
  principal: string;
}

async function connect(
  env: Env,
  a: WatchArgs,
  stale: string | undefined,
): Promise<Connected | End> {
  if (a.as !== undefined) {
    try {
      const x = await clientAs(env, a.as, stale);
      return {
        client: x.client,
        token: x.session.token,
        principal: `${x.key.server_id}/agent/${x.key.agent_id}`,
      };
    } catch (e) {
      return classifySignin(e instanceof Failure ? e : api(e));
    }
  }
  let c: Client;
  try {
    c = session(env).client;
  } catch (e) {
    return { kind: "fatal", failure: e as Failure };
  }
  try {
    const me = await c.me();
    return { client: c, token: "", principal: `${c.server}/account/${me.account.id}` };
  } catch (e) {
    return classify(e);
  }
}

const isEnd = (x: Connected | End): x is End => "kind" in x;

/** Follow the stream until `count` events, or for ever. */
export async function watch(env: Env, json: boolean, a: WatchArgs): Promise<void> {
  const items = [...a.projects.map((p) => `project:${p}`), ...a.chats.map((c) => `chat:${c}`)];
  if (a.inbox || items.length === 0) items.unshift("inbox");
  const [openMs, idleMs] = deadlines(env);
  let checkpoint: Checkpoint | undefined;
  let cursor: string | undefined;
  let names: ProjectNames = new Map();
  let seen = 0;
  let backoff = 1000;
  let stale: string | undefined;
  let reauthLeft = true;
  // The identity this watch, and its checkpoint, belong to.
  let pinned: string | undefined;
  try {
    for (;;) {
      const end = await (async (): Promise<End | "done"> => {
        // A refused token stays marked until a sign-in succeeds.
        const conn = await connect(env, a, stale);
        if (isEnd(conn)) return conn;
        stale = undefined;
        if (pinned !== undefined && pinned !== conn.principal) {
          throw fail(
            "client.identity_changed",
            "the saved login changed while the watch was away; start the watch again",
          );
        }
        if (pinned === undefined) {
          pinned = conn.principal;
          if (!json) names = await projectNames(conn.client);
        }
        let s: EventStream;
        try {
          s = await EventStream.open(conn.client, cursor, openMs);
        } catch (e) {
          const x = classify(e);
          if (x.kind === "auth") stale = conn.token;
          return x;
        }
        try {
          // The subscription answers within the same deadline, with `subscribed` or an error.
          let ack: Json;
          try {
            ack = await Promise.race([
              s.subscribe(items),
              Bun.sleep(openMs).then(() => Symbol.for("late")),
            ]);
          } catch (e) {
            return classify(e);
          }
          if (ack === Symbol.for("late")) return retry();
          const type = maybeStr(ack, "type");
          if (type === "error") {
            stale = conn.token;
            return frameError(ack);
          }
          if (type !== "subscribed") {
            return {
              kind: "fatal",
              failure: fail("client.protocol", "the server didn't answer the subscription"),
            };
          }
          backoff = 1000;
          // The checkpoint is named by the subscription as the server resolved it.
          if (!checkpoint) {
            const resolved = at(ack, "subscriptions");
            const canon = Array.isArray(resolved)
              ? list(ack, "subscriptions").filter((x) => typeof x === "string")
              : items;
            checkpoint = Checkpoint.open(env, conn.principal, canon as string[]);
            const saved = a.fresh ? undefined : checkpoint.load();
            if (saved !== undefined) {
              cursor = saved;
              return { kind: "reopen" };
            }
          }
          for (;;) {
            let f: Json;
            try {
              f = await s.nextWithin(idleMs);
            } catch (e) {
              return classify(e);
            }
            // A clean close: the server went away; come back.
            if (f === undefined) return retry();
            if (maybeStr(f, "type") === "error") {
              stale = conn.token;
              return frameError(f);
            }
            const c = maybeStr(f, "cursor");
            if (c !== undefined) cursor = c;
            if (maybeStr(f, "type") !== "heartbeat") {
              if (json) printJson(env, f);
              else {
                const l = watchLine(f, names);
                if (l !== undefined) env.out(`${l}\n`);
              }
              seen += 1;
            }
            // Handled: remember the position.
            if (checkpoint && cursor !== undefined) checkpoint.save(cursor);
            if (a.count !== undefined && seen >= a.count) return "done";
            reauthLeft = true;
          }
        } finally {
          s.close();
        }
      })();
      if (end === "done") return;
      if (end.kind === "reopen") continue;
      if (end.kind === "retry") {
        await env.sleep(Math.max(backoff, end.afterMs ?? 0));
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        continue;
      }
      // An agent signs in again, once per working connection.
      if (end.kind === "auth" && a.as !== undefined && reauthLeft) {
        reauthLeft = false;
        continue;
      }
      throw end.failure;
    }
  } finally {
    checkpoint?.lock.close();
  }
}
