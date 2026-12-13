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

import { admin, messages, segment } from "@hitmeup/client";
import { type Command, InvalidArgumentError } from "commander";
import * as adm from "./admin.ts";
import { open } from "./agent.ts";
import { enroll } from "./enroll.ts";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import { printJson, session } from "./io.ts";
import { at, maybeStr } from "./json.ts";
import { type LinkAction, link } from "./links.ts";
import { project as workProject } from "./messages.ts";
import type { Context } from "./program.ts";
import type { Scoped } from "./program-messages.ts";

const commaList = (v: string, all: string[] = []) => [...all, ...v.split(",").filter(Boolean)];

type Person = <A extends unknown[]>(
  f: (c: Context, ...a: A) => Promise<void>,
) => (...a: A) => Promise<void>;

/** Add the people's commands; `person` refuses them while an agent is selected. */
export function adminCommands(
  root: Command,
  env: Env,
  context: () => Context,
  person: Person,
  scoped: Scoped,
) {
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
  project
    .command("pause <project>")
    .description("pause a project: no new work starts there; accepted runs finish")
    .action(signedIn((c, p: string) => adm.projectPause(env, c, p, true)));
  project
    .command("resume <project>")
    .description("resume a paused project")
    .action(signedIn((c, p: string) => adm.projectPause(env, c, p, false)));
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
    .command("urgent <group> <setting>")
    .description("set or clear a waiting group's urgent mark (on or off)")
    .action(
      scoped(async (s, g: string, setting: string) => {
        if (setting !== "on" && setting !== "off") throw fail("client.usage", "Use on or off.");
        const p = workProject(s, env);
        const result = await call(
          admin.postJson(
            s.client,
            `/v1/projects/${segment(p)}/request-groups/${segment(g)}/urgent`,
            { urgent: setting === "on" },
          ),
        );
        if (s.json) printJson(env, result);
        else env.out(`${g}: urgent ${setting}.\n`);
      }),
    );
  const release = root.command("release").description("project release train");
  release
    .command("status")
    .description("show the release train")
    .action(
      scoped(async (s) => {
        const p = workProject(s, env);
        const result = await call(
          messages.getJson(s.client, `/v1/projects/${segment(p)}/release-train`),
        );
        if (s.json) printJson(env, result);
        else {
          const status = result as {
            waiting: { code: string; requests: string[]; urgent: boolean }[];
            due: { at: number; reason: string; label: string } | null;
            train: { code: string; state: string; steps: unknown[] } | null;
          };
          env.out(
            `Waiting groups: ${status.waiting.length ? status.waiting.map((g) => `${g.code} (${g.requests.join(", ")})${g.urgent ? " urgent" : ""}`).join(", ") : "none"}\n`,
          );
          env.out(
            status.due
              ? `Due: ${new Date(status.due.at).toISOString()} (${status.due.reason}; ${status.due.label})\n`
              : "Due: none\n",
          );
          env.out(
            status.train
              ? `Open train: ${status.train.code} (${status.train.state})\nSteps: ${JSON.stringify(status.train.steps)}\n`
              : "Open train: none\n",
          );
        }
      }),
    );
  release
    .command("now")
    .description("start a release train now")
    .action(
      scoped(async (s) => {
        const p = workProject(s, env);
        const result = await call(
          admin.postJson(s.client, `/v1/projects/${segment(p)}/release-train/now`),
        );
        if (s.json) printJson(env, result);
        else env.out(`Release train ${maybeStr(result, "code") ?? ""} started.\n`);
      }),
    );
  group
    .command("merge <source> <target>")
    .description("merge a Request group into another open group")
    .action(
      scoped(async (s, source: string, target: string) => {
        const p = workProject(s, env);
        const result = await call(
          admin.postJson(
            s.client,
            `/v1/projects/${segment(p)}/request-groups/${segment(source)}/merge`,
            { to: target },
          ),
        );
        if (s.json) printJson(env, result);
        else if (maybeStr(result, "status") === "pending")
          env.out(`Merge of ${source} into ${target} is pending.\n`);
        else env.out(`Merged ${source} into ${target}.\n`);
      }),
    );
  group
    .command("resume <code>")
    .description("resume a Request group that waits for a person on its branch")
    .option("--note <text>", "a note for the group journal")
    .option("--if-rev <n>", "only at this revision of the group", (v) => Number.parseInt(v, 10))
    .action(
      scoped(async (s, code: string, o: { note?: string; ifRev?: number }) => {
        const p = workProject(s, env);
        const body: { note?: string; if_rev?: number } = {};
        if (o.note !== undefined) body.note = o.note;
        if (o.ifRev !== undefined) body.if_rev = o.ifRev;
        const result = await call(
          admin.postJson(
            s.client,
            `/v1/projects/${segment(p)}/request-groups/${segment(code)}/resume`,
            body,
          ),
        );
        if (s.json) printJson(env, result);
        else if (at(result, "pending") === true)
          env.out(`Group ${code} still waits: the branch is being measured again.\n`);
        else env.out(`Group ${code} resumed (${maybeStr(result, "state") ?? "?"}).\n`);
      }),
    );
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
  group
    .command("give-seat <group> <agent>")
    .description("seat the owner of an agent in a group as member so the agent may act there")
    .action(signedIn((c, g: string, a: string) => adm.groupGiveSeat(env, c, g, a)));

  const ln = root
    .command("link")
    .description("links with other projects (owners and admins), and seats of their people");
  const run = (a: (...x: never[]) => LinkAction) =>
    signedIn((c, ...x: unknown[]) => link(env, c, a(...(x as never[]))));
  const many = (v: string, all: string[] = []) => [...all, v];
  ln.command("invite")
    .description("make a one-use code for another project's admin")
    .option("--share <group>", "a group to share with them (#review); repeatable", many)
    .option("--allow-dm", "allow direct messages across the link")
    .action(
      run((o: { share?: string[]; allowDm?: boolean }) => ({
        kind: "invite",
        share: o.share ?? [],
        allowDm: o.allowDm === true,
      })),
    );
  ln.command("accept <code>")
    .description("accept another project's code")
    .option("--share <group>", "a group of ours to share with them; repeatable", many)
    .option("--allow-dm", "allow direct messages across the link")
    .action(
      run((code: string, o: { share?: string[]; allowDm?: boolean }) => ({
        kind: "accept",
        code,
        share: o.share ?? [],
        allowDm: o.allowDm === true,
      })),
    );
  ln.command("ls")
    .description("list the links")
    .action(run(() => ({ kind: "ls" })));
  ln.command("revoke <peer>")
    .description("revoke a link (by the other project's name or id)")
    .action(run((peer: string) => ({ kind: "revoke", peer })));
  ln.command("seats <peer> <group>")
    .description(
      "let the linked project seat up to --max of its people in a group we share (0 takes them back)",
    )
    .requiredOption("--max <n>", "how many of their people may hold a seat", (v) => {
      if (!/^-?[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
      return Number(v);
    })
    .option("--approve-each", "each seat waits for our approval (hmu link approve)")
    .action(
      run((peer: string, g: string, o: { max: number; approveEach?: boolean }) => ({
        kind: "seats",
        peer,
        group: g,
        max: o.max,
        approveEach: o.approveEach === true,
      })),
    );
  ln.command("waiting <peer> <group>")
    .description("the seats in our group that wait for our approval")
    .action(run((peer: string, g: string) => ({ kind: "waiting", peer, group: g })));
  ln.command("approve <peer> <group> <name>")
    .description("approve a waiting seat: one of their people by name (or id)")
    .action(
      run((peer: string, g: string, name: string) => ({ kind: "approve", peer, group: g, name })),
    );
}
