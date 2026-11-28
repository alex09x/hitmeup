/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Settling a hosted run's answer from its record (crates/hmu/src/host_settle.rs):
// store the full text, send the reply, ack the message, each step saved
// before the next, so a host that ends anywhere on the way goes on from the
// record and never runs the command again.
// - The reply is the saved request, sent as it is with its key.
// - An answer the server gave is kept as said: accepted, a proposal, or
//   refused by a rule that ends the message (acked unanswered).
// - No answer, or a server fault: unconfirmed; sent again later inside
//   REPLAY_MS, past it parked.
// - Any other refusal parks the answer for the operator.
// - Another session holds the message, or the token was refused: kept as
//   it is, and the host ends.

import { ClientError, messages } from "@hitmeup/client";
import { agentApi } from "./agent.ts";
import { type Failure, fail } from "./failure.ts";
import { uploadBytes } from "./files.ts";
import type { Host } from "./host.ts";
import * as answers from "./host-answers.ts";
import { gone, taken } from "./host-lease.ts";
import { type Done, retried, why } from "./host-publish.ts";
import { forGood, receipt, refusedForGood, transient, unknown } from "./host-reply.ts";
import { published } from "./host-report.ts";

const LATE =
  "a send of its reply had no answer, and the time to send it again without posting it twice is over: the reply may be there or not";

/** Save `a` over the version it was read as; false (said): changed elsewhere, its word stands. */
async function save(h: Host, a: answers.Answer): Promise<boolean> {
  let kept: boolean;
  try {
    kept = await answers.replace(h.env.configDir, h.k.agent_id, a, false);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  if (!kept) h.say(`${a.id}: its kept answer was changed elsewhere; left as it is there`);
  return kept;
}

/** Park `a` for `code`: nothing more is done with it until the operator says. */
async function park(h: Host, a: answers.Answer, code: string, reason: string): Promise<boolean> {
  a.parked = { code, why: reason };
  if (!(await save(h, a))) return false;
  const state = a.tried || a.doubt ? "publish unconfirmed" : "did not publish";
  h.rep.ran(a.secs, `${state}: ${code}`);
  h.say(
    `${a.id} parked: ${reason}. It is not run again; \`hmu --as ${h.addr} host --answers\` says what can be done`,
  );
  return false;
}

/** The answer stays kept: `d` says why. Acked elsewhere meanwhile: the record goes. */
async function kept<T>(h: Host, a: answers.Answer, d: Done<T>, tried: boolean): Promise<boolean> {
  if (d.kind === "acked") {
    await h.forget(a);
    h.rep.ran(a.secs, "not published: handled elsewhere");
    h.say(`${a.id} was handled elsewhere; its answer is not sent`);
    return true;
  }
  const state = tried ? "publish unconfirmed" : "not published yet";
  h.rep.ran(a.secs, state);
  h.say(`${a.id} kept (${state}): ${why(d)}; its answer is sent later, the run is not repeated`);
  if (d.kind === "failed") throw d.failure;
  return false;
}

const asClient = (e: unknown) => (e instanceof ClientError ? e : undefined);

/**
 * Settle answer `a`, whose message's lease is this session's: whether it is
 * done (its record gone) or kept for a later pass or the operator (said).
 */
export async function settle(h: Host, given: answers.Answer): Promise<boolean> {
  const [dir, agent, id] = [h.env.configDir, h.k.agent_id, given.id];
  let a: answers.Answer | undefined;
  try {
    a = await answers.locked(dir, agent, () => answers.get(dir, agent, id));
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  if (a === undefined) return true;
  if (a.parked !== null) return false;
  const project = h.k.project_id;
  const ids: [string, string] = [project, id];
  if (a.sent === null) {
    const left = answers.replayLeft(a, h.env.now());
    if (left === 0) return park(h, a, "host.unconfirmed", LATE);
    const until = performance.now() + left;
    // 1. The full answer, stored and attached; stored again before each send.
    if (a.full !== null) {
      const full = new TextEncoder().encode(a.full);
      const timed: [typeof h.stop, boolean, number | undefined] = [
        h.stop,
        h.once,
        a.tried ? until : undefined,
      ];
      const done = await retried(h.env, h.own, timed, ids, "the full answer", (c) =>
        uploadBytes(c, project, `answer-${id}.md`, full),
      );
      if (done.kind === "late") return park(h, a, "host.unconfirmed", LATE);
      if (done.kind !== "got") return kept(h, a, done, false);
      if (done.got.ok) {
        const file = done.got.value;
        const atts = a.request.attachments as unknown[];
        if (!answers.attached(a)) {
          a.request.attachments = [file];
          if (!(await save(h, a))) return false;
        } else if (JSON.stringify(atts[0]) !== JSON.stringify(file)) {
          return park(
            h,
            a,
            "host.answer_changed",
            "its full answer was stored as another file than its reply names",
          );
        }
      } else {
        const f = agentApi(done.got.error);
        if (forGood(f)) return park(h, a, f.errorCode, `its full answer was refused: ${f.message}`);
        h.rep.ran(a.secs, "did not publish: the full answer was not stored");
        throw f;
      }
    }
    h.endsAfter("upload");
    // 2. The reply: the saved request, the same key each try; marked as
    // tried, with its time, before the first send.
    const first = !a.tried;
    if (first) {
      a.tried = true;
      a.tried_at = h.env.now();
      if (!(await save(h, a))) return false;
    }
    const sendUntil = first ? performance.now() + answers.REPLAY_MS : until;
    const [request, key] = [a.request, answers.answerKey(a)];
    const blank = h.env.var("HMU_HOST_ENDS_AFTER") === "receipt";
    let open = false;
    let bad: string | undefined;
    const record = a;
    const done = await retried(
      h.env,
      h.own,
      [h.stop, h.once, sendUntil],
      ids,
      "the reply",
      async (c) => {
        // Each send only for the record as this host read it.
        try {
          if (!(await answers.current(dir, agent, record))) return undefined;
        } catch (e) {
          bad = (e as Error).message;
          return undefined;
        }
        try {
          const v = await messages.send(c, project, request, key);
          return receipt(blank ? null : v);
        } catch (e) {
          const ce = asClient(e);
          if (ce !== undefined && unknown(ce)) open = true;
          throw e;
        }
      },
    );
    if (bad !== undefined) throw fail("client.config", bad);
    const fresh = !first || open;
    const maybe = fresh || a.doubt;
    const answered = done.kind === "got" && done.got.ok && done.got.value !== undefined;
    if (!fresh && !answered) {
      a.tried = false;
      a.tried_at = null;
      if (!(await save(h, a))) return false;
    }
    let sent: answers.Sent;
    if (done.kind === "got" && done.got.ok) {
      if (done.got.value === undefined) {
        h.say(`${id}: its kept answer was changed elsewhere; left as it is there`);
        return false;
      }
      sent = { proposed: done.got.value, refused: null };
    } else if (done.kind === "got" && !done.got.ok) {
      const e = done.got.error;
      const ce = asClient(e);
      if (ce !== undefined && refusedForGood(ce) && !maybe) {
        sent = { proposed: false, refused: [ce.code, ce.message] };
      } else if (ce?.isAuth) {
        h.rep.ran(a.secs, "did not publish: signed out");
        throw agentApi(ce);
      } else if (ce !== undefined && (unknown(ce) || transient(ce) || taken(ce))) {
        h.rep.ran(a.secs, unknown(ce) ? "publish unconfirmed" : `did not publish: ${ce.code}`);
        throw fail("client.api", ce.message);
      } else {
        const earlier = maybe ? "; an earlier send had no answer: the reply may be there" : "";
        const code = ce?.code ?? (e as Failure).errorCode;
        return park(h, a, code, `its reply was refused: ${e.message}${earlier}`);
      }
    } else if (done.kind === "late" && fresh) {
      return park(h, a, "host.unconfirmed", LATE);
    } else {
      return kept(h, a, done, maybe);
    }
    h.endsAfter("reply");
    // Confirmed: the full text is not needed any more.
    a.sent = sent;
    a.full = null;
    if (!(await save(h, a))) return false;
    h.endsAfter("accepted");
  }
  // What was published, not what the run printed, recorded before the ack can fail.
  const sent = a.sent ?? { proposed: false, refused: null };
  const code = sent.refused?.[0];
  const closed = code === answers.DISCARDED;
  h.rep.ran(
    a.secs,
    closed
      ? "closed by the operator: no further reply"
      : published(code, a.failed ?? undefined, sent.proposed),
  );
  // 3. The ack (acked elsewhere meanwhile, or gone: done all the same).
  const done = await retried(h.env, h.own, [h.stop, h.once, undefined], ids, "the ack", (c) =>
    messages.delivery(c, project, id, "ack"),
  );
  const ackOk =
    done.kind === "acked" ||
    (done.kind === "got" &&
      (done.got.ok ||
        (asClient(done.got.error) !== undefined && gone(done.got.error as ClientError))));
  if (!ackOk) {
    if (
      done.kind === "got" &&
      !done.got.ok &&
      !(asClient(done.got.error) && taken(done.got.error as ClientError))
    ) {
      throw agentApi(done.got.error);
    }
    // Answered: acked when it comes back, never run again.
    h.say(`${id} ${closed ? "closed" : "answered"}, not acked yet: ${why(done)}`);
    if (done.kind === "failed") throw done.failure;
    return false;
  }
  await h.forget(a);
  const from = `@${a.from}`;
  if (sent.refused !== null) {
    h.say(`${closed ? "closed" : "not answered"} ${id} from ${from}: ${sent.refused[1]}`);
  } else if (sent.proposed) {
    h.say(`proposed an answer to ${id} from ${from}: the chat's keeper decides`);
  } else {
    h.say(`answered ${id} from ${from}${a.failed !== null ? ` (${a.failed})` : ""}`);
  }
  return true;
}
