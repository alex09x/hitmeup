/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent bridge opencode --url URL --session ID`: T2 for an
// OpenCode server the user runs (crates/hmu/src/bridge.rs and
// bridge_pending.rs). When a wake delivery arrives that this session has not
// been offered, it posts one short notice turn to exactly that session.
//
// - It never picks a session by itself, and a newer bridge for the session
//   takes over (generation fence).
// - The URL is an origin by the shared rule; redirects are never followed.
// - A notice that reached the session is never posted again, even when the
//   model run after it failed. Each notice carries a reference and is saved
//   before it is posted; when the answer proves nothing it stays pending until
//   the reference shows in the session (delivered) or a window passes (offered
//   again): at least once. Only a post that never connected is given back at once.

import { randomBytes } from "node:crypto";
import { parseOrigin } from "@hitmeup/proto";
import { clientAs } from "./agent.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { Ledger, NOTICE_SETTLE_MS, sessionName } from "./hook-ledger.ts";
import { COALESCE_MS, notice, POLL_MS, Signin } from "./hook-wait.ts";
import { at, type Json, maybeStr } from "./json.ts";

/** The pause after a failed post. */
const BACKOFF_MS = 30_000;
/** How long one turn may take (the post returns when the turn ends). */
const TURN_MS = 30 * 60_000;

/** `provider/model` as two plain names, else undefined. */
export function parseModel(given: string): [string, string] | undefined {
  const plain = (s: string) => /^[A-Za-z0-9_.:@-]{1,128}$/.test(s);
  const slash = given.indexOf("/");
  if (slash < 0) return undefined;
  const [p, m] = [given.slice(0, slash), given.slice(slash + 1)];
  return plain(p) && m.split("/").every(plain) ? [p, m] : undefined;
}

const get = (url: string, ms: number) =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(ms) });

/** The messages of `session` (undefined: they cannot be read now). */
async function messages(url: string, session: string): Promise<Json[] | undefined> {
  try {
    const r = await get(`${url}/session/${session}/message`, 30_000);
    if (!r.ok) return undefined;
    const v = await r.json();
    return Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The texts of `session`'s messages (undefined: they cannot be read now). */
async function sessionTexts(url: string, session: string): Promise<string[] | undefined> {
  const ms = await messages(url, session);
  return ms?.flatMap((m) => {
    const parts = at(m, "parts");
    return (Array.isArray(parts) ? parts : [])
      .map((p) => maybeStr(p, "text"))
      .filter((t) => t !== undefined);
  });
}

/** The model for a turn: as given, else the session's last assistant one, else the server's default. */
async function modelFor(url: string, session: string, given?: string): Promise<Json> {
  const pm = given === undefined ? undefined : parseModel(given);
  if (pm) return { providerID: pm[0], modelID: pm[1] };
  const ms = await messages(url, session);
  for (const m of [...(ms ?? [])].reverse()) {
    const i = at(m, "info");
    if (
      maybeStr(i, "role") === "assistant" &&
      maybeStr(i, "providerID") !== undefined &&
      maybeStr(i, "modelID") !== undefined
    ) {
      return { providerID: at(i, "providerID"), modelID: at(i, "modelID") };
    }
  }
  return undefined;
}

/** What became of a notice post. */
export type Posted =
  /** OpenCode took the turn and the model answered. */
  | { kind: "done" }
  /** OpenCode's own answer shows the notice is in the session, though its model run failed. */
  | { kind: "accepted"; why: string }
  /** Sent, but the answer proves nothing: look in the session before anything else. */
  | { kind: "unknown"; why: string }
  /** Never sent (no connection): offer it again later. */
  | { kind: "not_arrived"; why: string };

const short = (s: string) => [...s].slice(0, 200).join("");
const NOT_CONNECTED = new Set([
  "ConnectionRefused",
  "FailedToOpenSocket",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EAI_AGAIN",
]);

/** Post `text` as a user turn to `session` on the OpenCode server `url`. */
export async function post(
  url: string,
  session: string,
  model: string | undefined,
  text: string,
): Promise<Posted> {
  const body: Record<string, Json> = { parts: [{ type: "text", text }] };
  const m = await modelFor(url, session, model);
  if (m !== undefined) body.model = m;
  let r: Response;
  try {
    r = await fetch(`${url}/session/${session}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(TURN_MS),
    });
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (NOT_CONNECTED.has(code))
      return { kind: "not_arrived", why: `cannot reach ${url}: ${(e as Error).message}` };
    // Sent, but no whole answer: it may have been taken.
    return { kind: "unknown", why: `${url}: no answer to the notice: ${(e as Error).message}` };
  }
  const raw = await r.text().catch(() => "");
  if (!r.ok) return { kind: "unknown", why: `${url} answered ${r.status}: ${short(raw)}` };
  // Only OpenCode's own answer for this very session counts.
  let v: Json = null;
  try {
    v = JSON.parse(raw);
  } catch {
    v = null;
  }
  const i = at(v, "info");
  if (
    at(i, "sessionID") !== session ||
    at(i, "role") !== "assistant" ||
    typeof at(i, "id") !== "string"
  ) {
    return {
      kind: "unknown",
      why: `${url} answered ${r.status}, but not as OpenCode for ${session}: ${short(raw)}`,
    };
  }
  // A model call that failed still answers 200, with the error on the message.
  const err = at(i, "error") ?? null;
  return err === null
    ? { kind: "done" }
    : { kind: "accepted", why: `${url}: the turn failed: ${short(JSON.stringify(err))}` };
}

/** Settle an unknown post by looking for `marker`: only finding it proves anything. */
async function settleOne(
  url: string,
  session: string,
  marker: string,
  why: string,
): Promise<Posted> {
  const texts = await sessionTexts(url, session);
  if (texts === undefined) return { kind: "unknown", why };
  return texts.some((t) => t.includes(marker))
    ? { kind: "accepted", why: `${why}; but the notice is in the session` }
    : { kind: "unknown", why: `${why}; not in the session (yet)` };
}

/**
 * Settle the pending notices of `ledger`: one found in the session is
 * delivered (its ids offered); one past the window is dropped (its ids
 * offered again); the rest stay. What happened, one line each.
 */
export async function settle(
  url: string,
  session: string,
  ledger: Ledger,
  now: number,
): Promise<string[]> {
  const pending = ledger.load().notices;
  if (pending.length === 0) return [];
  const texts = await sessionTexts(url, session);
  const lines: string[] = [];
  for (const n of pending) {
    const found = texts?.some((t) => t.includes(n.marker)) === true;
    const late = now - n.at >= NOTICE_SETTLE_MS;
    if (!found && !late) continue;
    lines.push(
      found
        ? `${n.marker}: arrived after all; not posted again`
        : `${n.marker}: no proof it arrived within ${NOTICE_SETTLE_MS / 60_000} min; offered again (at least once)`,
    );
    await ledger.update((s) => {
      if (found) for (const id of n.ids) s.offer(id);
      s.notices = s.notices.filter((x) => x.marker !== n.marker);
    });
  }
  return lines;
}

/** Run the bridge; with `once`, stop after the first wake or failed post, or when nothing is to be posted. */
export async function bridge(
  env: Env,
  addr: string,
  rawUrl: string,
  session: string,
  model: string | undefined,
  once: boolean,
) {
  if (sessionName(session) !== session)
    throw fail("client.usage", "--session takes an OpenCode session id (ses_…)");
  let url: string;
  try {
    url = parseOrigin(rawUrl);
  } catch (e) {
    throw fail(
      "client.usage",
      `--url is a local OpenCode server (http://127.0.0.1:PORT) or an https:// one: ${(e as Error).message}`,
    );
  }
  if (model !== undefined && parseModel(model) === undefined) {
    throw fail("client.usage", "--model takes provider/model, e.g. anthropic/claude-haiku-4-5");
  }
  const { client: c, key: k, session: s0 } = await clientAs(env, addr);
  // A bridge runs for hours: its sign-in renews and recovers as it goes.
  const si = new Signin(addr, c, s0.token);
  const ledger = Ledger.open(env.configDir, k.agent_id, session);
  const g = await ledger.update((s) => {
    s.generation += 1;
    return s.generation;
  });
  env.out(`bridging ${addr} to ${url} session ${session}\n`);
  for (;;) {
    if (ledger.load().generation !== g) {
      env.out("another bridge took this session over\n");
      return;
    }
    // Earlier notices first: what may have arrived is never posted again before it is settled.
    for (const l of await settle(url, session, ledger, env.now())) env.err(`hmu bridge: ${l}\n`);
    let fresh = (await si.wakeable(env, k, ledger)) ?? [];
    if (fresh.length === 0 && once) return;
    if (fresh.length > 0) {
      if (!fresh.some((i) => i.urgent)) {
        await env.sleep(COALESCE_MS);
        fresh = (await si.wakeable(env, k, ledger)) ?? fresh;
      }
      const now = env.now();
      const wanted = fresh.map((i) => i.id);
      // Fenced and atomic: only for ids nobody offered or claimed.
      const claim = await ledger.update((s) =>
        s.generation === g ? s.claim(wanted, now) : undefined,
      );
      if (!claim || claim[0] === 0) continue;
      const [attempt, got] = claim;
      const shown = fresh.filter((i) => got.includes(i.id));
      const text = notice(k.agent, shown);
      // A reference only this attempt carries: what `settle` looks for.
      const marker = `(ref ${randomBytes(8).toString("hex")})`;
      const more = Math.max(got.length - 5, 0);
      const refs = got.slice(0, 5).join(", ") + (more > 0 ? ` and ${more} more` : "");
      const bodyText = `hitmeup: ${text} [deliveries: ${refs}] ${marker}`;
      // Saved before the post: whatever happens next, it is settled before anything is posted again.
      await ledger.update((s) => {
        s.notices.push({ marker, ids: [...got], at: now });
      });
      let posted = await post(url, session, model, bodyText);
      if (posted.kind === "unknown") posted = await settleOne(url, session, marker, posted.why);
      const p = posted;
      await ledger.update((s) => {
        // Still unknown: the saved notice holds the ids back until found or its window passes.
        if (p.kind === "unknown") {
          s.abort(attempt);
          return;
        }
        if (p.kind === "not_arrived") s.abort(attempt);
        else s.confirm(attempt);
        s.notices = s.notices.filter((n) => n.marker !== marker);
      });
      if (p.kind === "done") env.out(`woke ${session}: ${text}\n`);
      else if (p.kind === "accepted") {
        env.err(`hmu bridge: ${p.why}; the notice is not posted again\n`);
        if (once) throw fail("bridge.turn_failed", p.why);
      } else {
        env.err(
          p.kind === "unknown"
            ? `hmu bridge: ${p.why}; can't tell whether it arrived: held until it shows in the session, or offered again after ${NOTICE_SETTLE_MS / 60_000} min\n`
            : `hmu bridge: ${p.why}; trying again later\n`,
        );
        if (once)
          throw fail(p.kind === "unknown" ? "bridge.uncertain" : "bridge.unreachable", p.why);
        await env.sleep(BACKOFF_MS);
        continue;
      }
      if (once) return;
    }
    await env.sleep(POLL_MS);
  }
}
