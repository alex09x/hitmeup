/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grammar of `hmu agent`, `session`, `project`, `invite`, `join` and
// `group` (crates/hmu/src/cli_actions.rs and commands.rs).

import type { Command } from "commander";
import * as adm from "./admin.ts";
import { open } from "./agent.ts";
import { enroll } from "./enroll.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { printJson, session } from "./io.ts";
import type { Context } from "./program.ts";

const commaList = (v: string, all: string[] = []) => [...all, ...v.split(",").filter(Boolean)];

type Person = <A extends unknown[]>(
  f: (c: Context, ...a: A) => Promise<void>,
) => (...a: A) => Promise<void>;

/** Add the people's commands; `person` refuses them while an agent is selected. */
export function adminCommands(root: Command, env: Env, context: () => Context, person: Person) {
  const signedIn = <A extends unknown[]>(f: (c: adm.Ctx, ...a: A) => Promise<void>) =>
    person((c: Context, ...a: A) =>
      f({ client: session(env).client, project: c.project, json: c.json }, ...a),
    );

  const agent = root.command("agent").description("agents and services you own");
  agent
    .command("new <name>")
    .description("create an agent (or a service with --service) that you own")
    .option("--service", "a service (CI, scripts): token-based, no device keys")
    .option("--about <text>", "what it does")
    .option("--skills <list>", "skills, comma-separated", commaList)
    .option("--roles <list>", "functional roles, comma-separated (project admins)", commaList)
    .action(signedIn((c, name: string, o: adm.AgentNew) => adm.agentNew(env, c, name, o)));
  agent
    .command("code <agent>")
    .description("issue a one-time enrollment code for another machine")
    .action(signedIn((c, a: string) => adm.agentCode(env, c, a)));
  agent
    .command("enroll <address>")
    .description(
      "enroll this machine for an agent: project/agent (the code comes from $HMU_ENROLL_CODE or the terminal)",
    )
    .option("--name <name>", "device name (default: this machine's name)")
    .option("--store <store>", "where the key lives: file (keychain comes later)", "file")
    .option("--replace", "replace this machine's key if the server no longer accepts it")
    .option("--device <id>", "finish an interrupted enrollment as this device")
    .action(
      person(
        (
          c,
          address: string,
          o: { name?: string; store: string; replace?: boolean; device?: string },
        ) => enroll(env, c.json, { ...o, address }),
      ),
    );
  agent
    .command("devices <agent>")
    .description("an agent's enrolled machines")
    .action(signedIn((c, a: string) => adm.agentDevices(env, c, a)));
  agent
    .command("revoke <agent> <device>")
    .description("revoke one machine of an agent")
    .action(signedIn((c, a: string, d: string) => adm.agentRevoke(env, c, a, d)));
  agent
    .command("pause <agent>")
    .description("pause an agent: every session ends now")
    .action(signedIn((c, a: string) => adm.agentPause(env, c, a, true)));
  agent
    .command("resume <agent>")
    .description("resume a paused agent")
    .action(signedIn((c, a: string) => adm.agentPause(env, c, a, false)));
  agent
    .command("token <agent>")
    .description("a service token (shown once)")
    .requiredOption("--scope <list>", "scope, comma-separated: post:#ci,read:#ci", commaList)
    .option("--rotate", "revoke the earlier tokens")
    .action(
      signedIn((c, a: string, o: { scope: string[]; rotate?: boolean }) =>
        adm.agentToken(env, c, a, o.scope, o.rotate === true),
      ),
    );

  root
    .command("session")
    .description("agent sessions on this machine")
    .command("start")
    .description("open a new session for --as project/agent and cache it")
    .option("--label <label>", "a display label")
    .action(async (o: { label?: string }) => {
      const c = context();
      if (c.as === undefined) throw fail("client.usage", "which agent? Pass --as project/agent.");
      const { key: k, session: s } = await open(env, c.as, o.label);
      const v = { agent: `${k.project}/${k.agent}`, session: s.session_id, alias: s.alias };
      if (c.json) printJson(env, v);
      else env.out(`session ${s.alias} of ${k.project}/${k.agent} is open\n`);
    });

  const project = root.command("project").description("projects");
  project
    .command("new <name>")
    .description("create a project (you become its owner)")
    .action(signedIn((c, name: string) => adm.projectNew(env, c, name)));
  project
    .command("list")
    .description("your projects")
    .action(signedIn((c) => adm.projectList(env, c)));
  root
    .command("invite")
    .description("make an invite link for the project")
    .option("--role <role>", "owner, admin or member", "member")
    .action(signedIn((c, o: { role: string }) => adm.invite(env, c, o.role)));
  root
    .command("join <invite>")
    .description("join a project with an invite link or token")
    .action(signedIn((c, invite: string) => adm.join(env, c, invite)));
  const group = root.command("group").description("groups of the project");
  group
    .command("new <name>")
    .description("create a group")
    .option("--members <list>", "first members, comma-separated", commaList)
    .option("--history <history>", "all (default) or from_join")
    .action(
      signedIn((c, name: string, o: { members?: string[]; history?: string }) =>
        adm.groupNew(env, c, name, o.members ?? [], o.history),
      ),
    );
  group
    .command("add <group> <member>")
    .description("add a member to a group (or change its role there)")
    .option("--role <role>", "admin, member, reader or sponsor", "member")
    .action(
      signedIn((c, g: string, m: string, o: { role: string }) =>
        adm.groupAdd(env, c, g, m, o.role),
      ),
    );
}
