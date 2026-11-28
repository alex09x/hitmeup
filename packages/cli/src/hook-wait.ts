/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The T2 waiter behind `hmu hook wait` (crates/hmu/src/hook_wait.rs):
// started at Stop, it waits for a wake delivery not offered before in this
// conversation, then, if it is still the newest waiter, offers it and wakes
// the agent once:
//
// - `exit` (Claude Code asyncRewake): the notice on stderr, then exit 2;
// - `codex-queue` (Codex): `codex queue --thread <session>` with the notice.
//
// The ids count as offered only after the notice went out; if it fails, they
// are offered again later. A queue call that hangs is stopped after 30 s; as
// it may have gone through, its ids are offered again only when their claim
// lapses. A waiter outlives any one session token, and an unreachable server
// is retried until the deadline. On its deadline, or when its harness exits,
// it ends silently.

import { type Client, ClientError } from "@hitmeup/client";
import { clientAs } from "./agent.ts";
import type { AgentKey } from "./agentkey.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { Failure, fail } from "./failure.ts";
import type { Ledger, State } from "./hook-ledger.ts";
import { sessionName } from "./hook-ledger.ts";
import { loadPolicy, mayWake } from "./hook-policy.ts";
import { type Item, pending, pendingIds } from "./hook-scan.ts";

/** How often the waiter looks. */
export const POLL_MS = 2000;
/** How often an armed waiter records that it still looks. */
export const HEARTBEAT_MS = 30_000;
/** One wake per burst: after the first new delivery, this long for more (not for urgent ones). */
export const COALESCE_MS = 5000;
/** The exit status that wakes Claude from an asyncRewake hook. */
export const EXIT_WAKE = 2;
/** How long `codex queue` may take ($HMU_CODEX_TIMEOUT_MS overrides). */
const QUEUE_TIMEOUT_MS = 30_000;

export type Deliver = "exit" | "codex-queue";

/** The one-line wake notice. */
export function notice(agent: string, items: readonly Item[]): string {
  const first = items[0] as Item;
  return `${items.length} new for @${agent}, first from @${first.from} in ${first.chat}. Call the hitmeup \`inbox\` tool, then \`read\` and \`reply\`.`;
}

const led = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
};

/** The sign-in of a long-lived waiter. */
export class Signin {
  constructor(
    private readonly addr: string,
    private client: Client,
    private token: string,
  ) {}

  /**
   * The new deliveries that may wake the agent: not offered or claimed, from a
   * sender its wake policy admits, not woken MAX_WAKES times unread.
   * Undefined: the server cannot be reached now; look again later.
   */
  async wakeable(env: Env, k: AgentKey, ledger: Ledger): Promise<Item[] | undefined> {
    const signIn = async (stale?: string) => {
      try {
        const x = await clientAs(env, this.addr, stale);
        this.client = x.client;
        this.token = x.session.token;
        return true;
      } catch (e) {
        if (e instanceof Failure && e.code === EXIT_AUTH) throw e;
        return false;
      }
    };
    if (!(await signIn())) return undefined;
    let all: Awaited<ReturnType<typeof pending>>;
    try {
      try {
        all = await pending(this.client, k.project_id);
      } catch (e) {
        // Refused: another process replaced the session, or it ended.
        if (!(e instanceof ClientError && e.server?.status === 401)) throw e;
        if (!(await signIn(this.token))) return undefined;
        all = await pending(this.client, k.project_id);
      }
    } catch (e) {
      if (e instanceof ClientError && e.kind === "transport") return undefined;
      const s = e instanceof ClientError ? e.server : undefined;
      if (s && (s.status >= 500 || s.retryable)) return undefined;
      throw e instanceof ClientError ? fail("client.api", e.message) : e;
    }
    // A broken policy ends the waiter, visibly: it never wakes anyone.
    let policy: ReturnType<typeof loadPolicy>;
    try {
      policy = loadPolicy(env.configDir, k.agent_id);
    } catch (e) {
      throw fail("client.config", (e as Error).message);
    }
    const now = env.now();
    // Forget what no longer waits, only after a complete scan.
    const ids = pendingIds(all);
    const off: State = all.complete
      ? await led(
          ledger.update((s) => {
            s.prune(ids);
            return s;
          }),
        )
      : ledger.load();
    return all.items.filter(
      (i) => !off.wasOffered(i.id, now) && off.mayWake(i.id) && mayWake(policy, i),
    );
  }
}

type Sent = { kind: "yes" } | { kind: "no"; why: string } | { kind: "unknown"; why: string };

/** `codex queue --thread <thread> --message <text>`, stopped after its limit; 4 KiB of stderr kept. */
async function codexQueue(env: Env, thread: string, text: string): Promise<Sent> {
  const bin = env.var("HMU_CODEX") ?? "codex";
  const t = env.var("HMU_CODEX_TIMEOUT_MS");
  const limit = t !== undefined && /^[0-9]+$/.test(t) ? Number(t) : QUEUE_TIMEOUT_MS;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([bin, "queue", "--thread", thread, "--message", text], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
  } catch (e) {
    return { kind: "no", why: `cannot run ${bin}: ${(e as Error).message}` };
  }
  const late = Symbol("late");
  const timer = Bun.sleep(limit).then(() => late);
  const said = new Response(child.stderr as ReadableStream).text();
  const r = await Promise.race([child.exited, timer]);
  if (r === late) {
    child.kill();
    return { kind: "unknown", why: `${bin} queue did not finish in ${limit} ms; stopped it` };
  }
  if (r === 0) return { kind: "yes" };
  const err = [...(await said)].slice(0, 4096).join("").trim();
  return { kind: "no", why: `${bin} queue failed (exit status: ${String(r)}): ${err}` };
}

/** Wait for a wake delivery and deliver one notice; a Failure with EXIT_WAKE is the wake. */
export async function waitForWake(
  env: Env,
  si: Signin,
  k: AgentKey,
  ledger: Ledger,
  waitS: number,
  deliver: Deliver,
  session: string,
): Promise<void> {
  // Codex needs the exact thread to queue into.
  let thread: string | undefined;
  if (deliver === "codex-queue") {
    if (sessionName(session) !== session)
      throw fail("client.usage", "codex-queue needs the hook's session_id");
    thread = session;
  }
  const start = env.now();
  const deadline = start + waitS * 1000;
  // A new waiter takes over by its generation only; it is not a fence.
  const g = await led(
    ledger.update((s) => {
      s.generation += 1;
      s.armed_until = deadline;
      s.waiter_pid = process.pid;
      s.looked_at = start;
      return s.generation;
    }),
  );
  // Disarm, only if still the newest waiter: a newer one owns the state.
  const disarm = () =>
    led(
      ledger.update((s) => {
        if (s.generation === g) s.disarm();
      }),
    );
  const parent = process.ppid;
  let beat = start;
  const look = async () => {
    try {
      return await si.wakeable(env, k, ledger);
    } catch (e) {
      // A failure ends this waiter: disarm, so `doctor` never shows a waiter that is gone.
      await disarm().catch(() => {});
      throw e;
    }
  };
  for (;;) {
    // A newer waiter, a clear or another runtime took over.
    if (ledger.load().generation !== g) return;
    // The harness is gone (Codex leaves async hooks running).
    if (process.ppid !== parent) return disarm();
    let fresh = (await look()) ?? [];
    const now = env.now();
    if (now - beat >= HEARTBEAT_MS) {
      beat = now;
      await led(
        ledger.update((s) => {
          if (s.generation === g) s.looked_at = now;
        }),
      );
    }
    if (fresh.length > 0 && !fresh.some((i) => i.urgent)) {
      await env.sleep(COALESCE_MS);
      // Unreachable now: wake for what was seen.
      fresh = (await look()) ?? fresh;
    }
    if (fresh.length > 0) {
      const at = env.now();
      // The look and the pause count against the deadline: a waiter past it never wakes.
      if (at >= deadline) return disarm();
      const wanted = fresh.map((i) => i.id);
      // Fenced and atomic: only the newest waiter, for ids nobody offered or claimed meanwhile.
      const claim = await led(
        ledger.update((s): [number, string[]] | undefined => {
          if (s.generation !== g) return undefined;
          const [attempt, got] = s.claim(wanted, at);
          if (attempt === 0) return [0, got];
          s.woke(got);
          s.last_attempt_at = at;
          s.disarm();
          return [attempt, got];
        }),
      );
      if (!claim) return;
      const [attempt, got] = claim;
      if (attempt === 0) {
        await env.sleep(POLL_MS);
        continue;
      }
      const shown = fresh.filter((i) => got.includes(i.id));
      const text = `hitmeup: ${notice(k.agent, shown)}`;
      let sent: Sent;
      if (thread === undefined) {
        // A broken output never uses up the wakes: not sent.
        try {
          env.err(`${text}\n`);
          sent = { kind: "yes" };
        } catch (e) {
          sent = { kind: "no", why: e instanceof Error ? e.message : String(e) };
        }
      } else sent = await codexQueue(env, thread, text);
      await led(
        ledger.update((s) => {
          // A queued Codex message is in the thread: offered. Claude wakes only
          // once this hook exited 2, which it cannot see: the claim stays until
          // the agent reads them or it lapses.
          if (sent.kind === "yes" && thread !== undefined && s.confirm(attempt))
            s.last_wake_at = at;
          // Surely not delivered: free the ids and give the wake back.
          if (sent.kind === "no") {
            s.abort(attempt);
            s.unwoke(got);
          }
        }),
      );
      if (sent.kind === "yes") {
        // The notice is already on stderr: exit 2 with nothing more.
        if (thread === undefined) throw new Failure(EXIT_WAKE, "", "hook.wake");
        return;
      }
      throw fail(thread === undefined ? "client.io" : "hook.codex_queue", sent.why);
    }
    if (env.now() >= deadline) return disarm();
    await env.sleep(POLL_MS);
  }
}
