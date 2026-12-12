/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The command-line grammar and how a run ends (crates/hmu/src/cli.rs,
// lib.rs and commands.rs): commander parses, each command runs with the
// Env, and a failure prints `hmu: <message>` to stderr and, with --json,
// its full error to stdout, where agents parse it.

import { Command, CommanderError } from "commander";
import { type Env, EXIT_OK, EXIT_USAGE } from "./env.ts";
import { Failure, fail } from "./failure.ts";
import { printJson, VERSION } from "./io.ts";
import * as account from "./login.ts";
import { paceVerifyCommand } from "./pace-verify-cmd.ts";
import { adminCommands } from "./program-admin.ts";
import {
  attachCommand,
  harnessCommands,
  hookCommands,
  hostCommand,
  liveCommands,
  mcpCommand,
} from "./program-live.ts";
import { messageCommands, scoped } from "./program-messages.ts";
import { workCommands } from "./program-work.ts";
import { workerCommands } from "./program-worker.ts";

/** The global options every command sees. */
export interface Context {
  json: boolean;
  /** The project (id or name) for project commands, or $HMU_PROJECT. */
  project: string | undefined;
  /** Every -p/--project value in the order given (a command may take the last as its target). */
  projects: string[];
  /** An agent enrolled on this machine, `project/agent`, or $HMU_AS. */
  as: string | undefined;
}

/** Build the program for one run; `ran` hears the context of the command that runs. */
export function program(env: Env, ran: (c: Context) => void): Command {
  const projects: string[] = [];
  const root = new Command("hmu")
    .description("hitmeup command line")
    .version(VERSION)
    .option("--json", "print machine-readable JSON instead of text")
    .option(
      "-p, --project <project>",
      "the project (id or name) for project commands (or $HMU_PROJECT)",
      (v: string) => {
        projects.push(v);
        return v;
      },
    )
    .option("--as <project/agent>", "act as an agent enrolled on this machine (or $HMU_AS)")
    .exitOverride()
    .configureOutput({ writeOut: (s) => env.out(s), writeErr: (s) => env.err(s) });

  const context = (): Context => {
    const o = root.opts<{ json?: boolean; project?: string; as?: string }>();
    const as = o.as ?? env.var("HMU_AS");
    const c = {
      json: o.json === true,
      project: o.project,
      projects: [...projects],
      as: as === "" ? undefined : as,
    };
    ran(c);
    return c;
  };
  // A person's command never runs while an agent is selected: it would
  // silently use the person's login instead.
  const person =
    <A extends unknown[]>(f: (c: Context, ...a: A) => Promise<void>) =>
    async (...a: A) => {
      const c = context();
      if (c.as !== undefined) {
        throw fail(
          "client.as_agent",
          `this is a person's command, and ${c.as} is selected (--as or HMU_AS); run it without --as and with HMU_AS unset`,
        );
      }
      await f(c, ...a);
    };

  root
    .command("login")
    .description("sign this machine in with a device code approved in the browser")
    .option("--server <url>", "server origin, e.g. https://hmu.example.lan (or $HMU_SERVER)")
    .option("--name <name>", "device name shown in the device list (default: the host name)")
    .option("--no-browser", "do not open the browser; only print the link")
    .option("--ca-file <path>", "extra root CA in PEM for the server (or $HMU_CA_FILE)")
    .action(
      person(
        async (c, o: { server?: string; name?: string; browser: boolean; caFile?: string }) => {
          const args: account.LoginArgs = { noBrowser: !o.browser };
          if (o.server !== undefined) args.server = o.server;
          if (o.name !== undefined) args.name = o.name;
          if (o.caFile !== undefined) args.caFile = o.caFile;
          await account.login(env, c.json, args);
        },
      ),
    );
  root
    .command("whoami")
    .description("show the signed-in account and device")
    .action(person((c) => account.whoami(env, c.json)));
  const devices = root.command("devices").description("list or revoke this account's devices");
  devices
    .command("list", { isDefault: true })
    .description("this account's devices")
    .action(person((c) => account.devices(env, c.json)));
  devices
    .command("revoke <id>")
    .description("revoke a device (this one: also log out)")
    .action(person((c, id: string) => account.revokeDevice(env, c.json, id)));
  root
    .command("logout")
    .description("revoke this device's token and forget it")
    .action(person((c) => account.logout(env, c.json)));
  const run = scoped(env, context);
  adminCommands(root, env, context, person, run);
  messageCommands(root, env, run);
  workCommands(root, env, run, context);
  workerCommands(root, env, context);
  paceVerifyCommand(root, env);
  liveCommands(root, env, context);
  mcpCommand(root, env, context);
  hookCommands(root, env, context);
  attachCommand(root, env, context);
  hostCommand(root, env, context);
  harnessCommands(root, env, context);
  return root;
}

/** Run `hmu` with `args` (without the program name); the exit status. */
export async function run(args: readonly string[], env: Env): Promise<number> {
  let json = false;
  try {
    await program(env, (c) => {
      json = c.json;
    }).parseAsync([...args], { from: "user" });
    return EXIT_OK;
  } catch (e) {
    // Help and --version end with status 0; any other parse error is usage.
    if (e instanceof CommanderError) return e.exitCode === 0 ? EXIT_OK : EXIT_USAGE;
    if (!(e instanceof Failure)) throw e;
    // An empty message: the command already said everything.
    if (e.message !== "") env.err(`hmu: ${e.message}\n`);
    if (json) printJson(env, e.toJson());
    return e.code;
  }
}
