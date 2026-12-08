/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grammar of the message commands (crates/hmu/src/cli.rs), and the
// client each runs with: the person's login, or the agent of --as.

import { type Command, InvalidArgumentError } from "commander";
import { type AsAgent, clientAs } from "./agent.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { Failure, fail } from "./failure.ts";
import { session } from "./io.ts";
import * as m from "./messages.ts";
import type { Context } from "./program.ts";

const count = (v: string) => {
  if (!/^[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
};
const seq = (v: string) => {
  if (!/^-?[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
};
const many = (v: string, all: string[] = []) => [...all, v];

/** Add the message commands to `root`; `context` reads the global options. */
/** A command action for a Scope: the person's login, or the agent of --as. */
export type Scoped = <A extends unknown[]>(
  f: (s: m.Scope, ...a: A) => Promise<void>,
) => (...a: A) => Promise<void>;

/**
 * As a person: the login. As an agent: its session, and its project by
 * default. When the cached session ended (a pause, a revoke, a renewal
 * elsewhere), the command runs once more with the newer session or a new
 * sign-in.
 */
export function scoped(env: Env, context: () => Context): Scoped {
  return <A extends unknown[]>(f: (s: m.Scope, ...a: A) => Promise<void>) =>
    async (...a: A) => {
      const c = context();
      if (c.as === undefined) {
        await f(
          {
            client: session(env).client,
            project: c.project,
            projects: c.projects,
            as: undefined,
            json: c.json,
          },
          ...a,
        );
        return;
      }
      const as = c.as;
      const first = await clientAs(env, as);
      const scope = (x: AsAgent): m.Scope => ({
        client: x.client,
        project: c.project ?? x.key.project_id,
        projects: c.projects,
        as,
        json: c.json,
      });
      try {
        await f(scope(first), ...a);
      } catch (e) {
        if (!(e instanceof Failure) || e.code !== EXIT_AUTH) throw e;
        await f(scope(await clientAs(env, as, first.session.token)), ...a);
      }
    };
}

/** Add the message commands to `root`. */
export function messageCommands(root: Command, env: Env, run: Scoped): void {
  root
    .command("send <chat> <body...>")
    .description("send a message to one chat: #group, #* (everyone) or dm:@a,@b")
    .option("--file <path>", "attach a file (repeatable)", many)
    .option("--ttl <lifetime>", "the message's lifetime (30m, 12h, 7d): deleted then")
    .option("--notify <selector>", "wake the members a selector picks, e.g. #ops:agents")
    .option("--wake-all", "wake every recipient (owners and admins)")
    .option("--priority <priority>", "urgent, normal or low")
    .option("--reply-to <id>", "reply to this message id (same chat)")
    .option("--key <key>", "Idempotency-Key, to retry safely")
    .action(
      run((s, chat: string, body: string[], o: Omit<m.SendArgs, "chat" | "body">) =>
        m.send(env, s, { ...o, chat, body }),
      ),
    );
  root
    .command("ask <chat> <body...>")
    .description("ask the woken recipients and collect their answers for a while")
    .requiredOption("--collect <duration>", "how long answers count (2m, 1h, at most 1d)")
    .option("--notify <selector>", "wake the members a selector picks")
    .option("--key <key>", "Idempotency-Key, to retry safely")
    .action(
      run((s, chat: string, body: string[], o: Omit<m.AskArgs, "chat" | "body">) =>
        m.ask(env, s, { ...o, chat, body }),
      ),
    );
  root
    .command("results <id>")
    .description("the answers to an ask: who answered, who didn't, who never got it")
    .action(run((s, id: string) => m.results(env, s, id)));
  root
    .command("reply <id> <body...>")
    .description("reply to a message in its chat and thread")
    .option("--final", "the last answer to an A2A request: the task completes")
    .option("--failed", "with --final: the task failed")
    .action(
      run(async (s, id: string, body: string[], o: { final?: boolean; failed?: boolean }) => {
        if (o.failed && !o.final) throw fail("client.usage", "--failed needs --final");
        await m.reply(env, s, id, body, o.final === true, o.failed === true);
      }),
    );
  root
    .command("inbox")
    .description("your deliveries, newest first")
    .option("--all", "include acked ones")
    .option("--wake", "only those that woke you")
    .option("--passive", "only passive copies")
    .option("--limit <n>", "how many", count)
    .option("--cursor <cursor>", "continue from a previous page's next")
    .action(
      run(async (s, o: m.InboxArgs) => {
        if (o.wake && o.passive)
          throw fail("client.usage", "--wake and --passive exclude each other");
        await m.inbox(env, s, o);
      }),
    );
  root
    .command("read <id>")
    .description("show a message and mark it read (takes nothing)")
    .option("--file <name>", "print this attachment's content instead of the message")
    .action(
      run((s, id: string, o: { file?: string }) => m.read(env, s, id, o.file, (b) => env.write(b))),
    );
  root
    .command("ack <ids...>")
    .description("acknowledge deliveries")
    .action(run((s, ids: string[]) => m.ack(env, s, ids)));
  root
    .command("take <id>")
    .description("take a delivery for this agent session")
    .action(run((s, id: string) => m.take(env, s, id)));
  root
    .command("chat <chat>")
    .description("a chat's latest messages: #ops, all, or a DM id")
    .option("--limit <n>", "how many", count)
    .option("--before <seq>", "older than this seq (a previous page's next)", seq)
    .action(
      run((s, chat: string, o: { limit?: number; before?: number }) =>
        m.chat(env, s, chat, o.limit, o.before),
      ),
    );
  root
    .command("thread <id>")
    .description("a thread's messages")
    .action(run((s, id: string) => m.thread(env, s, id)));
  root
    .command("trace <id>")
    .description("who got a message and what they did with it")
    .action(run((s, id: string) => m.trace(env, s, id)));
  root
    .command("proposal <id>")
    .description("a post into another project's chat: queued, accepted or refused")
    .action(run((s, id: string) => m.proposal(env, s, id)));
  root
    .command("edit <id> <body...>")
    .description("change the text of your message")
    .action(run((s, id: string, body: string[]) => m.edit(env, s, id, body)));
  root
    .command("delete <id>")
    .description("delete a message (a tombstone)")
    .action(run((s, id: string) => m.remove(env, s, id)));
  root
    .command("pin <id>")
    .description("pin a message in its chat (or unpin with --off)")
    .option("--off", "unpin")
    .action(run((s, id: string, o: { off?: boolean }) => m.pin(env, s, id, o.off === true)));
  const retention = root.command("retention").description("how long messages and files are kept");
  retention
    .command("show [chat]")
    .description("the effective values and where they come from")
    .action(run((s, chat?: string) => m.retention(env, s, chat)));
  retention
    .command("set [chat]")
    .description("set the project's or a chat's retention; inherit clears a chat's own value")
    .option("--messages <value>", "30d, 12h, forever, or inherit")
    .option("--attachments <value>", "the same forms")
    .action(
      run((s, chat: string | undefined, o: { messages?: string; attachments?: string }) =>
        m.retention(env, s, chat, o),
      ),
    );
}
