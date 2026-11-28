/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A linked author's delivery gets a fixed notice (crates/hmu/src/host_linked.rs);
// its text never reaches the program. One notice per thread, journaled in
// `<host dir>/<agent_id>.linked/<thread>.json` so a retry never posts twice.

import { join } from "node:path";
import { type Client, ClientError, files, messages } from "@hitmeup/client";
import { agentApi } from "./agent.ts";
import { fail } from "./failure.ts";
import type { Host } from "./host.ts";
import * as answers from "./host-answers.ts";
import { receipt } from "./host-reply.ts";
import { at, list, str } from "./json.ts";
import { replyChat } from "./messages.ts";
import { line } from "./msgfmt.ts";
import { hostDir } from "./worker-scope.ts";

export const NOTICE =
  "This agent cannot answer senders from a linked project until the machine owner allows it.";

interface Mark {
  anchor: string;
  attempted: number | null;
  confirmed: boolean;
}

/** A definite refusal: the server will never take this notice as it is. */
function permanent(e: unknown): boolean {
  const s = e instanceof ClientError ? e.server : undefined;
  return (
    s !== undefined &&
    s.status >= 400 &&
    s.status < 500 &&
    !s.retryable &&
    s.status !== 429 &&
    s.status !== 401 &&
    !s.code.startsWith("auth.") &&
    s.code !== "delivery.taken"
  );
}

/** Whether message `m` (delivery `id`) is from a linked author and was held with the notice. */
export async function holdLinked(h: Host, c: Client, m: unknown, id: string): Promise<boolean> {
  if (str(at(m, "from"), "kind") !== "remote") return false;
  const thread = str(m, "thread") || id;
  if (thread === "" || thread.length > 64 || !/^[A-Za-z0-9]+$/.test(thread)) {
    throw fail("client.protocol", "Invalid thread ID in the delivery.");
  }
  const [config, agent] = [h.env.configDir, h.k.agent_id];
  const dir = join(hostDir(config, agent), `${agent}.linked`);
  const file = `${thread}.json`;
  const local = async <T>(f: () => T): Promise<T> => {
    try {
      return await answers.locked(config, agent, f);
    } catch (e) {
      throw fail("client.config", (e as Error).message);
    }
  };
  const load = () => files.loadJson(dir, file) as Mark | undefined;
  const save = (mark: Mark) => files.save(dir, file, JSON.stringify(mark));
  const now = h.env.now();
  const mark = await local(() => {
    files.createDir(dir);
    const old = load();
    if (old !== undefined) return old;
    const made: Mark = { anchor: id, attempted: null, confirmed: false };
    save(made);
    return made;
  });
  if (!mark.confirmed) {
    const project = h.k.project_id;
    let page: unknown;
    try {
      page = await messages.thread(c, project, thread);
    } catch (e) {
      if (permanent(e))
        return parkLinked(h, m, id, thread, (e as Error).message, mark.attempted !== null);
      throw agentApi(e);
    }
    const seen = list(page, "items").some(
      (row) => str(at(row, "from"), "id") === agent && str(row, "body") === NOTICE,
    );
    if (!seen) {
      const attempted = await local(() => {
        const saved = load();
        if (saved === undefined) throw new Error("Missing linked notice journal.");
        saved.attempted ??= now;
        save(saved);
        return saved.attempted;
      });
      if (now < attempted || now - attempted >= answers.REPLAY_MS) {
        const why = "The first linked notice is unconfirmed past the server's receipt window.";
        return parkLinked(h, m, id, thread, why, true);
      }
      const body = { chat: replyChat(m), reply_to: mark.anchor, body: NOTICE };
      let reply: unknown;
      try {
        reply = await messages.send(c, project, body, `host-linked-${thread}`);
      } catch (e) {
        if (!permanent(e)) throw agentApi(e);
        const parked = await parkLinked(
          h,
          m,
          id,
          thread,
          (e as Error).message,
          mark.attempted !== null,
        );
        // Only a definite first refusal frees this notice for another anchor.
        if (mark.attempted === null) {
          await local(() => {
            const s = load();
            if (
              s !== undefined &&
              !s.confirmed &&
              s.anchor === mark.anchor &&
              s.attempted === attempted
            ) {
              files.remove(dir, file);
            }
          });
        }
        return parked;
      }
      try {
        receipt(reply);
      } catch (e) {
        throw agentApi(e);
      }
    }
    const first = await local(() => {
      const saved = load();
      if (saved === undefined) throw new Error("Missing linked notice journal.");
      if (saved.confirmed) return false;
      saved.confirmed = true;
      save(saved);
      return true;
    });
    if (first) h.say(`Thread ${thread}: ${NOTICE}`);
  }
  try {
    await messages.delivery(c, h.k.project_id, id, "ack");
  } catch (e) {
    throw agentApi(e);
  }
  return true;
}

async function parkLinked(
  h: Host,
  m: unknown,
  id: string,
  thread: string,
  reason: string,
  doubt: boolean,
) {
  const why = line(reason, 400);
  const answer: answers.Answer = {
    id,
    from: str(at(m, "from"), "name") || "linked sender",
    secs: 0,
    failed: null,
    request: { chat: replyChat(m), body: NOTICE, reply_to: id, attachments: [] },
    full: null,
    sent: null,
    tried: false,
    tried_at: null,
    parked: { code: "host.linked_notice", why },
    rev: 0,
    born: 0,
    doubt,
  };
  let made: boolean;
  try {
    made = await answers.create(h.env.configDir, h.k.agent_id, answer);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  if (made) h.say(`Thread ${thread}: notice for ${id} parked. ${why}`);
  return true;
}
