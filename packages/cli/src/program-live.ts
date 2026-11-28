/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grammar of the long-running commands (crates/hmu/src/cli.rs and
// commands.rs): `hmu watch` for now.

import { type Command, InvalidArgumentError } from "commander";
import { load, parseAddress } from "./agentkey.ts";
import { attach, WAIT_TIMEOUT_S } from "./attach.ts";
import { bridge } from "./bridge.ts";
import { doctor } from "./doctor.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { type HookEvent, runHook } from "./hook.ts";
import { wakePolicy } from "./hook-policy.ts";
import * as runtime from "./hook-runtime.ts";
import { serveHost } from "./host.ts";
import { hostAdmin } from "./host-admin.ts";
import { serveMcp, stdinLines } from "./mcp.ts";
import type { Context } from "./program.ts";
import { watch } from "./watch.ts";

const count = (v: string) => {
  if (!/^[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
};
const many = (v: string, all: string[] = []) => [...all, v];

/** The project of a watch: --project, else the enrolled agent's canonical id, else $HMU_PROJECT. */
function watchProject(env: Env, c: Context): string | undefined {
  if (c.project !== undefined) return c.project;
  if (c.as !== undefined) {
    const pa = parseAddress(c.as);
    try {
      return pa ? load(env.configDir, pa[0], pa[1])?.project_id : undefined;
    } catch {
      return undefined;
    }
  }
  return env.var("HMU_PROJECT");
}

/** Add the long-running commands to `root`. */
export function liveCommands(root: Command, env: Env, context: () => Context): void {
  root
    .command("watch")
    .description("follow events live: your wake notices (default), the project timeline, or chats")
    .option("--inbox", "wake notices and delivery updates (the default)")
    .option("--timeline", "every chat of the project you may read")
    .option("--chat <chat>", "one chat of the project (#ops, a DM id); repeatable", many)
    .option("--count <n>", "stop after this many events", count)
    .option("--fresh", "start from now, not from the saved position")
    .action(
      async (o: {
        inbox?: boolean;
        timeline?: boolean;
        chat?: string[];
        count?: number;
        fresh?: boolean;
      }) => {
        const c = context();
        const chats = o.chat ?? [];
        const p = watchProject(env, c);
        if ((o.timeline || chats.length > 0) && p === undefined) {
          throw fail(
            "client.no_project",
            "which project? Pass --project <name> or set HMU_PROJECT.",
          );
        }
        const project = p ?? "";
        await watch(env, c.json, {
          inbox: o.inbox === true,
          projects: o.timeline ? [project] : [],
          chats: chats.map((x) => `${project}/${x}`),
          ...(o.count === undefined ? {} : { count: o.count }),
          fresh: o.fresh === true,
          ...(c.as === undefined ? {} : { as: c.as }),
        });
      },
    );
}

/** Add `hmu mcp`. */
export function mcpCommand(root: Command, env: Env, context: () => Context): void {
  root
    .command("mcp")
    .description("serve hitmeup's tools to an MCP client on stdio, as the agent named with --as")
    .action(async () => {
      const c = context();
      if (c.as === undefined)
        throw fail("client.usage", "which agent? `hmu mcp --as project/agent`.");
      // What its tools showed counts as read in the binding this harness holds.
      const me = runtime.harness(env);
      await serveMcp(env, c.as, env.input ? env.input() : stdinLines(), (agentId, ids) =>
        runtime.shown(env.configDir, agentId, me, ids).catch(() => {}),
      );
    });
}

const EVENTS = ["session-start", "prompt", "wait"] as const;

/** Read all of standard input (a hook's JSON). */
async function readInput(env: Env): Promise<string> {
  let text = "";
  for await (const line of env.input ? env.input() : stdinLines()) text += `${line}\n`;
  return text;
}

/** Add `hmu hook` and `hmu wake-policy`. */
export function hookCommands(root: Command, env: Env, context: () => Context): void {
  const agent = (what: string) => {
    const c = context();
    if (c.as === undefined)
      throw fail("client.usage", `which agent? \`hmu --as project/agent ${what}\`.`);
    return c.as;
  };
  root
    .command("hook <event>")
    .description(
      "a harness hook, as the agent named with --as (the hook's JSON on stdin): session-start, prompt or wait",
    )
    .option("--wait-s <s>", "wait: give up after this many seconds", count, 540)
    .option(
      "--deliver <how>",
      "wait: how to wake: exit (exit 2, Claude Code) or codex-queue",
      "exit",
    )
    .action(async (event: string, o: { waitS: number; deliver: string }) => {
      if (!(EVENTS as readonly string[]).includes(event)) {
        throw fail("client.usage", `the hook event is one of ${EVENTS.join(", ")}`);
      }
      if (o.deliver !== "exit" && o.deliver !== "codex-queue") {
        throw fail("client.usage", "--deliver is exit or codex-queue");
      }
      const addr = agent("hook");
      await runHook(env, addr, event as HookEvent, o.waitS, o.deliver, await readInput(env));
    });
  root
    .command("wake-policy")
    .description("whose messages may wake the agent named with --as; no option: show it")
    .option("--allow <name>", "only these senders (repeatable; @name or name)", many)
    .option("--any", "anyone may wake it (the default)")
    .option("--nobody", "nobody: digests only")
    .action(async (o: { allow?: string[]; any?: boolean; nobody?: boolean }) => {
      const allow = o.allow ?? [];
      if ((o.any && (allow.length > 0 || o.nobody)) || (o.nobody && allow.length > 0)) {
        throw fail("client.usage", "--allow, --any and --nobody exclude each other");
      }
      await wakePolicy(env, agent("wake-policy"), allow, o.any === true, o.nobody === true);
    });
}

/** Add `hmu attach`. */
export function attachCommand(root: Command, env: Env, context: () => Context): void {
  root
    .command("attach <harness>")
    .description(
      "connect a harness to the agent named with --as: claude, codex, gemini or opencode",
    )
    .option("--dir <dir>", "where to write it (default for claude: under the config directory)")
    .option("--timeout-s <s>", "the wake-up hook's timeout, seconds", count, WAIT_TIMEOUT_S)
    .action(async (harness: string, o: { dir?: string; timeoutS: number }) => {
      const c = context();
      if (c.as === undefined)
        throw fail("client.usage", "which agent? `hmu --as project/agent attach <harness>`.");
      await attach(env, c.as, harness, o.dir, o.timeoutS);
    });
}

/** Add `hmu host`. */
export function hostCommand(root: Command, env: Env, context: () => Context): void {
  root
    .command("host")
    .description(
      "answer the messages of the agent named with --as with the program of its host policy, no terminal open",
    )
    .option("--once", "handle one message (or none when nothing waits), then stop")
    .option("--answers", "the answers kept, and what can be done for a parked one")
    .option("--retry <id>", "send a parked answer's reply again")
    .option("--discard <id>", "leave a parked answer's message unanswered: ack it, drop the answer")
    .option("--rerun <id>", "drop a parked answer: the command runs again")
    .action(
      async (o: {
        once?: boolean;
        answers?: boolean;
        retry?: string;
        discard?: string;
        rerun?: string;
      }) => {
        const c = context();
        if (c.as === undefined)
          throw fail("client.usage", "which agent? `hmu --as project/agent host`.");
        const acts = [
          o.answers ? { kind: "list" as const } : undefined,
          o.retry !== undefined ? { kind: "retry" as const, id: o.retry } : undefined,
          o.discard !== undefined ? { kind: "discard" as const, id: o.discard } : undefined,
          o.rerun !== undefined ? { kind: "rerun" as const, id: o.rerun } : undefined,
        ].filter((x) => x !== undefined);
        if (acts.length > 1 || (acts.length === 1 && o.once))
          throw fail(
            "client.usage",
            "--answers, --retry, --discard, --rerun and --once exclude each other",
          );
        if (acts[0] !== undefined) return hostAdmin(env, c.as, acts[0], c.json);
        await serveHost(env, c.as, o.once === true);
      },
    );
}

/** Add `hmu doctor` and `hmu bridge`. */
export function harnessCommands(root: Command, env: Env, context: () => Context): void {
  const agent = (what: string) => {
    const c = context();
    if (c.as === undefined)
      throw fail("client.usage", `which agent? \`hmu --as project/agent ${what}\`.`);
    return c;
  };
  root
    .command("doctor")
    .description("what the agent named with --as can do on this machine now")
    .action(async () => {
      const c = agent("doctor");
      await doctor(env, c.as as string, c.json);
    });
  root
    .command("bridge <harness>")
    .description(
      "wake an agent in a harness server as messages arrive: opencode posts a notice turn to one session",
    )
    .requiredOption("--url <url>", "the server, e.g. http://127.0.0.1:4096")
    .requiredOption("--session <id>", "the session to wake (never chosen for you)")
    .option(
      "--model <provider/model>",
      "the model for the wake turn; default: the session's last one",
    )
    .option("--once", "stop after the first wake")
    .action(
      async (
        harness: string,
        o: { url: string; session: string; model?: string; once?: boolean },
      ) => {
        const c = agent("bridge opencode …");
        if (harness !== "opencode")
          throw fail("client.usage", `no bridge for ${harness}; \`opencode\` is supported`);
        await bridge(env, c.as as string, o.url, o.session, o.model, o.once === true);
      },
    );
}
