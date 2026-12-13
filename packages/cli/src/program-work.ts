/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grammar of the board's commands (crates/hmu/src/cli_work.rs and
// cli_delegate.rs). The Queue itself and `runner trust` come with the worker.

import { admin, messages, segment } from "@hitmeup/client";
import { type Command, InvalidArgumentError } from "commander";
import * as ask from "./ask-cmd.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import type { Context } from "./program.ts";
import type { Scoped } from "./program-messages.ts";
import { serveQueue } from "./queue.ts";
import { queueStats } from "./queue-stats-cmd.ts";
import { settleCommands } from "./request-settle.ts";
import { rulesCommands } from "./rules-cmd.ts";
import { serveRunner } from "./runner.ts";
import { runnerTrust } from "./runner-trust.ts";
import * as setup from "./setup-cmd.ts";
import * as w from "./work-cmd.ts";

const int = (v: string) => {
  if (!/^-?[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
};
const many = (v: string, all: string[] = []) => [...all, v];

/** Add the board's commands to `root`. */
export function workCommands(root: Command, env: Env, run: Scoped, context: () => Context): void {
  rulesCommands(root, env, run);
  const request = root
    .command("request")
    .description("the board: what someone wants, from Inbox to Done");
  request
    .command("new <chat> <title...>")
    .description("write a Request into a group: hmu request new '#dev' Dark theme")
    .option("--text <text>", "the wish in more words")
    .option("--file <file>", "the wish in more words, from a file")
    .option("--code <code>", "its short name (2-12 of a-z, 0-9); made from the title otherwise")
    .option("--key <key>", "Idempotency-Key, to retry safely")
    .action(
      run(async (s, chat: string, title: string[], o: w.RequestNew) => {
        if (o.text !== undefined && o.file !== undefined)
          throw fail("client.usage", "--text and --file exclude each other");
        await w.requestNew(env, s, chat, title, o);
      }),
    );
  request
    .command("list")
    .description("the Requests you may see")
    .option("--state <states>", "only these states, comma-separated")
    .action(run((s, o: { state?: string }) => w.requestList(env, s, o.state)));
  request
    .command("show <code>")
    .description("one Request: its spec, its Tickets, its journal")
    .action(run((s, code: string) => w.requestShow(env, s, code)));
  request
    .command("spec <code> [words...]")
    .description("write its spec (in Shaping): from --file, or the words given")
    .option("--file <file>", "the spec from a file")
    .option("--if-rev <n>", "only if the Request is still at this revision", int)
    .action(
      run(async (s, code: string, words: string[], o: { file?: string; ifRev?: number }) => {
        if (words.length > 0 && o.file !== undefined)
          throw fail("client.usage", "--file and words exclude each other");
        await w.requestSpec(env, s, code, words, o.file, o.ifRev);
      }),
    );
  request
    .command("answer <code> [choices]")
    .description("answer every question in the pending round")
    .requiredOption("--round <n>", "the round", int)
    .requiredOption("--if-rev <n>", "the revision you read", int)
    .option("--recommended", "take every recommendation")
    .action(
      run(
        async (
          s,
          code: string,
          choices: string | undefined,
          o: { round: number; ifRev: number; recommended?: boolean },
        ) => {
          if ((choices === undefined) === (o.recommended !== true)) {
            throw fail("client.usage", "give the choices (1b, 2a) or --recommended, not both");
          }
          await w.requestAnswer(env, s, code, {
            ...o,
            ...(choices === undefined ? {} : { choices }),
          });
        },
      ),
    );
  request
    .command("return <code>")
    .description("return a draft for revision")
    .requiredOption("--if-rev <n>", "the revision you read", int)
    .requiredOption("--note <note>", "what to change")
    .action(
      run((s, code: string, o: { ifRev: number; note: string }) =>
        w.requestReturn(env, s, code, o.ifRev, o.note),
      ),
    );
  request
    .command("move <code> <to>")
    .description("move it: shaping, building (accepts the spec), done, cancelled")
    .option("--note <note>", "a few words on why")
    .option("--if-rev <n>", "only if the Request is still at this revision", int)
    .action(
      run((s, code: string, to: string, o: { note?: string; ifRev?: number }) =>
        w.requestMove(env, s, code, to, o.note, o.ifRev),
      ),
    );

  settleCommands(request, env, run, int);

  const ticket = root
    .command("ticket")
    .description("the board: one slice of a Request (site#2), from Backlog to Done");
  ticket
    .command("new <code> <title...>")
    .description("write a Ticket of a Request: hmu ticket new site Write the page")
    .option("--text <text>", "what to do, in more words")
    .option("--file <file>", "what to do, from a file")
    .option(
      "-c, --criterion <text>",
      "one condition that is true when it is done (repeatable)",
      many,
    )
    .option("--profile <profile>", "the check profile it is checked with")
    .option("--blocked-by <ticket>", "a Ticket it waits for, like site#1 (repeatable)", many)
    .option("--key <key>", "Idempotency-Key, to retry safely")
    .action(
      run((s, code: string, title: string[], o: w.TicketNew) =>
        w.ticketNew(env, s, code, title, o),
      ),
    );
  ticket
    .command("list [code]")
    .description("the Tickets you may see, or those of one Request")
    .action(run((s, code?: string) => w.ticketList(env, s, code)));
  ticket
    .command("show <name>")
    .description("one Ticket: its criteria, what it waits for, its journal")
    .action(run((s, name: string) => w.ticketShow(env, s, name)));
  ticket
    .command("diff <name>")
    .description("the change of its candidate against its base: files and patch (cut at 64 KiB)")
    .option("--repo <path>", "a Git repository of the project to read it from (repeatable)", many)
    .action(
      run((s, name: string, o: { repo?: string[] }) => w.ticketDiff(env, s, name, o.repo ?? [])),
    );
  ticket
    .command("edit <name>")
    .description("change a Ticket; criteria and blocks are replaced as a whole")
    .option("--title <title>", "the new title")
    .option("--text <text>", "the new text")
    .option("--file <file>", "the new text, from a file")
    .option("-c, --criterion <text>", "the new criteria, one each (repeatable)", many)
    .option("--profile <profile>", "the check profile; an empty name takes it away")
    .option(
      "--blocked-by <ticket>",
      "the Tickets it waits for now (repeatable; only in Backlog)",
      many,
    )
    .option("--no-blocks", "it waits for nothing any more")
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(run((s, name: string, o: w.TicketEdit) => w.ticketEdit(env, s, name, o)));
  ticket
    .command("move <name> <to>")
    .description("move it: backlog, ready, running, review, accepted, cancelled, superseded")
    .option("--note <note>", "a few words on why")
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(
      run((s, name: string, to: string, o: { note?: string; ifRev?: number }) =>
        w.ticketMove(env, s, name, to, o.note, o.ifRev),
      ),
    );
  ticket
    .command("take <name>")
    .description("take a Ready Ticket: it runs, held by you")
    .action(run((s, name: string) => w.ticketTake(env, s, name)));
  ticket
    .command("accept <name>")
    .description("accept a Ticket that is in Review")
    .option("--note <note>", "a few words")
    .option("--if-rev <n>", "the revision you read and accept", int)
    .action(
      run((s, name: string, o: { note?: string; ifRev?: number }) =>
        w.ticketAccept(env, s, name, o.note, o.ifRev),
      ),
    );
  ticket
    .command("requeue <name>")
    .description(
      "put an accepted Ticket that waits for the lead because of its group back in the Queue, without Review",
    )
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(
      run((s, name: string, o: { ifRev?: number }) => w.ticketRequeue(env, s, name, o.ifRev)),
    );
  ticket
    .command("review-again <name>")
    .description(
      "schedule a fresh review of the Ticket's current candidate without rebuilding it (after a failed review)",
    )
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(
      run((s, name: string, o: { ifRev?: number }) => w.ticketReviewAgain(env, s, name, o.ifRev)),
    );
  ticket
    .command("return <name>")
    .description("return a Ticket from Review for a fix; say what to fix")
    .requiredOption("--note <note>", "what to fix")
    .option("--if-rev <n>", "the revision of the Ticket you read", int)
    .action(
      run((s, name: string, o: { note: string; ifRev?: number }) =>
        w.ticketReturn(env, s, name, o.note, o.ifRev),
      ),
    );
  ticket
    .command("ask <name> [words...]")
    .description("ask a linked project for work from a Ticket; the words are the text of the ask")
    // --project is also the global option that names the working project:
    // `-p A ticket ask T --project B` (two values: the first works, the last
    // is asked), or `--project B` with $HMU_PROJECT naming the working one.
    // --to is the same as the target --project.
    .option("--to <project>", "the linked project to ask (its link alias; same as --project)")
    .requiredOption("--title <title>", "the title of the Request it gets")
    .option("--file <file>", "the text of the ask, from a file")
    .option("--key <key>", "idempotency key; the same key is the same ask")
    .option("--previous <ask>", "the id of the earlier ask to the same project this one objects to")
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(
      run((s, name: string, words: string[], o: ask.AskOpts) =>
        ask.ticketAsk(env, s, name, words, o),
      ),
    );
  ticket
    .command("withdraw <name>")
    .description("take back the open ask of a Ticket; the other project's Request is cancelled")
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(
      run((s, name: string, o: { ifRev?: number }) => ask.ticketWithdraw(env, s, name, o.ifRev)),
    );
  ticket
    .command("decide <name> <decision>")
    .description(
      "decide an ask that stopped at the round limit: `accept` the answer of the other project, or order the `work`",
    )
    .option("--if-rev <n>", "only if the Ticket is still at this revision", int)
    .action(
      run((s, name: string, decision: string, o: { ifRev?: number }) =>
        ask.ticketDecide(env, s, name, decision, o.ifRev),
      ),
    );
  const ticketThread = ticket
    .command("thread")
    .description("the thread of a Ticket's ask, shared with the other project");
  ticketThread
    .command("list <name>")
    .description("the messages, in thread order, with author and project")
    .action(run((s, name: string) => ask.ticketThread(env, s, name)));
  ticketThread
    .command("post <name> [words...]")
    .description("post a message: the words, or --file")
    .option("--file <file>", "the message, from a file")
    .action(
      run((s, name: string, words: string[], o: { file?: string }) =>
        ask.ticketPost(env, s, name, words, o.file),
      ),
    );
  const requestThread = request
    .command("thread")
    .description("the thread of the ask a Request came in by, shared with the asking project");
  requestThread
    .command("list <code>")
    .description("the messages, in thread order, with author and project")
    .action(run((s, code: string) => ask.requestThread(env, s, code)));
  requestThread
    .command("post <code> [words...]")
    .description("post a message: the words, or --file")
    .option("--file <file>", "the message, from a file")
    .action(
      run((s, code: string, words: string[], o: { file?: string }) =>
        ask.requestPost(env, s, code, words, o.file),
      ),
    );

  root
    .command("board")
    .description("every Request you may see, and their Tickets by state")
    .action(run((s) => w.board(env, s)));
  root
    .command("waiting")
    .description("what waits for you on the board, with the commands that clear it")
    .option("--wait", "wait until something waits for you (returns at once if something does)")
    .option("--timeout <n>", "with --wait: give up after N seconds (exit status 4)", int)
    .action(run((s, o: { wait?: boolean; timeout?: number }) => w.waiting(env, s, o)));
  root
    .command("fix-rounds [n]")
    .description("how many fix rounds a Ticket gets before a person decides; with N, set it")
    .action(run((s, n?: string) => w.fixRounds(env, s, n === undefined ? undefined : int(n))));

  const repo = root
    .command("repo")
    .description("where the code of the project is (owners and admins set it)");
  repo
    .command("set <name>")
    .description("bind a repository: its name here, its git address, its base branch")
    .requiredOption("--url <url>", "the git address every Runner of the project reaches")
    .option("--author-name <name>", "Git name recorded on commits for this repository")
    .option("--author-email <email>", "Git email recorded on commits for this repository")
    .option("--base <branch>", "the base branch", "main")
    .action(
      run(
        (
          s,
          name: string,
          o: { url: string; base: string; authorName?: string; authorEmail?: string },
        ) => setup.repoSet(env, s, name, o),
      ),
    );
  repo
    .command("list")
    .description("the repositories bound")
    .action(run((s) => setup.repoList(env, s)));

  const profile = root.command("profile").description("how a result is checked: named commands");
  profile
    .command("set <name>")
    .description("set a check profile (a new revision each time)")
    .requiredOption("--repo <repo>", "the repository it checks")
    .option("--check <command>", "one check command, split at spaces (repeatable, in order)", many)
    .option(
      "--check-json <argv>",
      "one check command as a JSON list of arguments (repeatable)",
      many,
    )
    .option("--no-checks", "no check commands: the builder and the reviewer run the tests")
    .option("--timeout-s <s>", "the time limit of one command, seconds", int)
    .action(run((s, name: string, o: setup.ProfileSet) => setup.profileSet(env, s, name, o)));
  profile
    .command("show <name>")
    .description("a profile's newest revision: its commands and its digest")
    .action(run((s, name: string) => setup.profileShow(env, s, name)));
  profile
    .command("list")
    .description("the profiles set")
    .action(run((s) => setup.profileList(env, s)));

  const runner = root
    .command("runner")
    .description("Runners: who may run, and (with --as) this machine's Runner");
  runner
    .option("--once", "do at most one Run, then stop")
    .option("--shape", "shape local Requests as a Coordinator")
    .option("--delegated", "legacy flag: linked jobs wait for the machine owner's consent")
    .action((o: { once?: boolean; shape?: boolean; delegated?: boolean }) =>
      serveRunner(env, context().as, o.once === true, o.shape === true, o.delegated === true),
    );
  runner
    .command("allow <agent>")
    .description("allow a device of an agent to run (owners and admins)")
    .requiredOption("--device <id>", "the device id")
    .option("--family <family>", "the model family used by this Runner")
    .action(
      run((s, agent: string, o: { device: string; family?: string }) =>
        setup.runnerAllow(env, s, agent, o.device, o.family),
      ),
    );
  runner
    .command("revoke <agent>")
    .description("end a device's right to run")
    .requiredOption("--device <id>", "the device id")
    .action(
      run((s, agent: string, o: { device: string }) => setup.runnerRevoke(env, s, agent, o.device)),
    );
  runner
    .command("list")
    .description("the devices allowed to run")
    .action(run((s) => setup.runnerList(env, s)));
  runner
    .command("trust <what> <name>")
    .description(
      "on this machine, with --as: allow a repository (repo) or a check profile (profile) as the project has it now",
    )
    .option("--yes", "do not ask: it was read")
    .action((what: string, name: string, o: { yes?: boolean }) =>
      runnerTrust(env, context().as, what, name, o.yes === true),
    );

  const queue = root
    .command("queue")
    .description("land checked candidates using a dedicated Queue device");
  queue
    .option("--once", "one pass, then stop")
    .action((o: { once?: boolean }) => serveQueue(env, context().as, o.once === true));
  queue
    .command("prune")
    .description(
      "once per working repository: delete the hmu/* Run branches of Requests closed earlier",
    )
    .action(() => serveQueue(env, context().as, true, undefined, true));
  queue
    .command("enroll <agent>")
    .description("enroll an agent device for one repository's base branch")
    .requiredOption("--device <id>", "the device id")
    .requiredOption("--repo <repo>", "the repository")
    .action(
      run((s, agent: string, o: { device: string; repo: string }) =>
        w.queueEnroll(env, s, agent, o.device, o.repo),
      ),
    );
  queue
    .command("stats")
    .description("Tickets the Queue landed in the last hours: per hour, batch and single")
    .option("--hours <n>", "the window in hours, 1 to 720 (default 24)", int)
    .option("--repo <repo>", "only this repository")
    .action(run((s, o: { hours?: number; repo?: string }) => queueStats(env, s, o.hours, o.repo)));
  queue
    .command("withdraw <ticket>")
    .description("take a Ticket out before a landing intent is recorded")
    .requiredOption("--if-rev <n>", "its current Queue revision", int)
    .action(
      run((s, ticket: string, o: { ifRev: number }) => w.queueWithdraw(env, s, ticket, o.ifRev)),
    );

  const d = root.command("delegation").description("delegate work over an approved peer link");
  d.command("map <peer> <mapping>")
    .description("approve a local repository and group for a link's shared mapping name")
    .requiredOption("--repo <repo>", "the repository")
    .requiredOption("--chat <chat>", "the group")
    .action(
      run((s, peer: string, mapping: string, o: { repo: string; chat: string }) =>
        setup.delegation(env, s, (root) =>
          admin.putJson(s.client, `${root}/maps/${segment(peer)}/${segment(mapping)}`, o),
        ),
      ),
    );
  d.command("offer <ticket>")
    .description("delegate the Ready Ticket at the given revision")
    .requiredOption("--peer <peer>", "the peer")
    .requiredOption("--mapping <mapping>", "the mapping")
    .requiredOption("--base <sha>", "the base")
    .requiredOption("--if-rev <n>", "the revision", int)
    .option("--id <id>", "the delegation id")
    .action(
      run(
        (
          s,
          ticket: string,
          o: { peer: string; mapping: string; base: string; ifRev: number; id?: string },
        ) =>
          setup.delegation(env, s, (root) =>
            admin.postJson(s.client, root, {
              ticket,
              peer: o.peer,
              mapping: o.mapping,
              base: o.base,
              if_rev: o.ifRev,
              id: o.id ?? null,
            }),
          ),
      ),
    );
  d.command("admit <peer> <id>")
    .description("admit the offer using a profile of this project")
    .requiredOption("--generation <n>", "the generation", int)
    .requiredOption("--if-rev <n>", "the revision", int)
    .requiredOption("--profile <profile>", "the profile")
    .option("--single", "one Ticket only")
    .action(
      run(
        (
          s,
          peer: string,
          id: string,
          o: { generation: number; ifRev: number; profile: string; single?: boolean },
        ) =>
          setup.delegation(env, s, (root) =>
            admin.postJson(s.client, `${root}/${segment(peer)}/${segment(id)}/admit`, {
              generation: o.generation,
              if_rev: o.ifRev,
              profile: o.profile,
              single: o.single === true,
            }),
          ),
      ),
    );
  d.command("cancel <ticket>")
    .description("retire the current delegation and free the origin Ticket")
    .requiredOption("--if-rev <n>", "the revision", int)
    .action(
      run((s, ticket: string, o: { ifRev: number }) =>
        setup.delegation(env, s, (root) =>
          admin.postJson(s.client, `${root}/cancel`, { ticket, if_rev: o.ifRev }),
        ),
      ),
    );
  d.command("return <ticket>")
    .description("retire the current generation and offer a fix to the same peer")
    .requiredOption("--if-rev <n>", "the revision", int)
    .requiredOption("--note <note>", "what to fix")
    .action(
      run((s, ticket: string, o: { ifRev: number; note: string }) =>
        setup.delegation(env, s, (root) =>
          admin.postJson(s.client, `${root}/return`, { ticket, if_rev: o.ifRev, note: o.note }),
        ),
      ),
    );
  d.command("list")
    .description("show visible delegations and peer Requests")
    .action(run((s) => setup.delegation(env, s, (root) => messages.getJson(s.client, root))));
}
