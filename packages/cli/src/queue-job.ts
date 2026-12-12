/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's git work on one entry (crates/hmu/src/queue_git_job.rs):
// prepare a landing (the candidate on the base as it is now, its checks run
// again unless the very commit the Runner checked fast-forwards, staged on a
// recovery ref), then land it with the base moved only from the expected
// old commit, read back from the remote.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { delegation, GROUP_CONFLICT_PATHS_MAX, RULES_MISSING_MAX, review } from "@hitmeup/proto";
import { type Failure, fail } from "./failure.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { conflictNamed } from "./queue-conflict.ts";
import { groupBranch, requireBranch, syncBranch, syncConflictWhy } from "./queue-group.ts";
import { samePatch } from "./queue-patch.ts";
import { renumberAtLanding, renumberNote } from "./queue-renumber-git.ts";
import { queueRulesFor } from "./queue-rules.ts";
import { stagedMerge, stagedTree } from "./queue-staged.ts";
import { finishWork, type Landing, startWork } from "./queue-work.ts";
import { loadRouting } from "./route-config.ts";
import { notAllowed } from "./runner-build.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { refreshConflictDiffs } from "./runner-conflict.ts";
import type { EndCommandOptions } from "./runner-end-command.ts";
import type { Git } from "./runner-git.ts";
import {
  checkCandidate,
  forCandidate,
  reviewedMessage,
  singleCandidate,
  ticketMessage,
  transport,
  verifyAuthors,
  withLandingNote,
} from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { commonHistory, delta, updateBase } from "./runner-git-merge.ts";
import { Job } from "./runner-job.ts";
import { indexPath, runDir } from "./runner-place.ts";
import { missingNote } from "./runner-rules.ts";
import type { RulesSourceOptions } from "./runner-rules-source.ts";
import { useStore } from "./runner-store.ts";

export const config = (why: string) => fail("client.config", why);
export const noWord = (why: string) => fail("client.transport", line(why, 800));

export const field = (v: unknown, name: string): string => {
  const x = at(v, name);
  if (typeof x !== "string" || x === "") throw config(`The Queue hand-off is missing ${name}.`);
  return x;
};

export const git_ = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (e) {
    if ((e as Failure).errorCode !== undefined) throw e;
    throw noWord((e as Error).message);
  }
};

/** The recovery ref of a landing of `head`. */
export const staging = (q: unknown, head: string) =>
  `refs/heads/hmu/queue/${field(q, "ticket_id").toLowerCase()}/${head}`;

/** Make the recovery ref `ref` of `head` in the store `m`; it stays on this machine. */
async function stage(git: Git, m: string, head: string, ref: string): Promise<void> {
  const at0 = await git_(git.remote(m, m, ref));
  if (at0 !== undefined) {
    if (at0 === head) return;
    throw config("The Queue recovery ref already names a different commit.");
  }
  const e = await git.push(m, m, head, ref);
  if (e !== undefined && (await git_(git.remote(m, m, ref))) !== head) throw noWord(e.why);
}

type Obj = Record<string, unknown>;

/** The outcomes of a landing the server keeps facts with: the note on missing entries goes there. */
const NOTED = new Set(["intent", "recheck", "red"]);

/**
 * `prepare` of entry `q` with its rules resolved first. The note naming each
 * missing entry and why goes to `say` and, as `rules_missing`, with the
 * outcome the server records (even when the checks print nothing).
 */
export async function prepareRuled(
  state: string,
  cfg: RunnerConfig,
  addr: string,
  q: Obj,
  cancel: Promise<string>,
  say: (t: string) => void,
  configDir: string,
  o: RulesSourceOptions = {},
): Promise<Obj> {
  const ruled = await queueRulesFor(cfg, configDir, q, o);
  if (ruled.missing !== undefined) say(ruled.missing.trimEnd());
  // The end-of-run command is the machine owner's, from the worker file; the Queue log is its sink.
  let setting: EndCommandOptions["setting"];
  try {
    setting = loadRouting(configDir)?.end_of_run;
  } catch (e) {
    say(`end-of-run commands not run: ${(e as Error).message}`);
  }
  const out = await prepare(state, cfg, addr, ruled.entry, cancel, say, { setting, log: say });
  const note = missingNote(ruled.entry, RULES_MISSING_MAX)?.trimEnd();
  return note !== undefined && NOTED.has(String(out.action))
    ? { ...out, rules_missing: note }
    : out;
}

/** Prepare the landing of entry `q`: red, an intent with its checks, or a recheck of a changed diff. */
export async function prepare(
  state: string,
  cfg: RunnerConfig,
  addr: string,
  q: Obj,
  cancel: Promise<string>,
  say: (t: string) => void = () => {},
  end: EndCommandOptions = {},
): Promise<Obj> {
  const id = at(q, "id");
  if (!Number.isInteger(id)) throw config("Queue entry id is missing.");
  if (at(at(q, "source"), "delegated") === true) throw config(delegation.CONSENT_REQUIRED);
  const h = {
    run: { id: `queue-${id}`, mode: "plain" },
    repo: at(q, "repo"),
    profile: at(q, "profile"),
    // The project's rules as queueRules resolved them; absent when the project has none.
    // Only the Queue's own checks of the landing run here, and they get no rules.
    ...(at(q, "rules") === undefined ? {} : { rules: at(q, "rules") }),
  };
  const why = notAllowed(cfg, h);
  if (why !== undefined) throw config(why);
  const repo = at(q, "repo");
  const [url, branch, name] = [field(repo, "url"), field(repo, "base"), field(repo, "name")];
  const w = runDir(state, name, h.run.id);
  // An old folder gets the command per copy before it is replaced; a kept one fails the job.
  await startWork(w, state, h.run.id, end, say);
  try {
    return await land({ state, cfg, addr, q, cancel, say, end, h, w, url, branch, name });
  } finally {
    // Whatever the result, the copies get the command, then the folder goes.
    await finishWork(w, state, h.run.id, end, say);
  }
}

async function land(c: Landing): Promise<Obj> {
  const { state, cfg, addr, q, cancel, say, end, h, w, url, branch, name } = c;
  let git: Git;
  try {
    git = forCandidate(cfg.git_env, at(q, "author"));
  } catch (e) {
    throw config((e as Error).message);
  }
  // The candidate and the staging ref are refs of the project's own store, never of its remote.
  const m = await git_(useStore(git, cfg, state, name));
  // A Ticket of a group lands on its group's branch, made when the group started. If it is gone,
  // the landing stops: making it again from the base would lose what landed on it before.
  const onto = groupBranch(q);
  if (onto !== undefined) {
    await requireBranch(git, m, url, onto);
    // The branch follows the base: the candidate is rebuilt against the updated branch.
    const synced = await syncBranch(git, m, url, branch, onto, join(w, "sync"));
    if ("conflicts" in synced)
      return {
        action: "red",
        manual: true,
        why: syncConflictWhy(onto, branch, synced.conflicts),
        group_conflict: {
          branch: onto,
          paths: synced.conflicts
            .filter((p) => p !== "" && p.length <= 500)
            .slice(0, GROUP_CONFLICT_PATHS_MAX),
        },
      };
  }
  const old = await git_(git.base(m, url, onto ?? branch));
  const source = at(q, "source");
  const [base, head, ref] = [field(source, "base"), field(source, "head"), field(source, "ref")];
  // A lead merged it by hand, or an earlier landing did: nothing to merge or check.
  // Asked before the ref is fetched: the ref may be gone or moved since the merge.
  let landed: boolean;
  try {
    landed = await git.contains(m, head, old);
  } catch {
    // The commit is not in the store (not in the base): it is at its ref.
    await git_(git.fetchCommit(m, m, ref, head));
    landed = await git_(git.contains(m, head, old));
  }
  if (landed) {
    return { action: "contained", base: old };
  }
  await git_(git.fetchCommit(m, m, ref, head));
  try {
    await checkCandidate(git, m, base, head);
  } catch (e) {
    return { action: "red", manual: true, why: (e as Error).message };
  }
  let next: string;
  let renumbered = false;
  const ticket = field(q, "name");
  // The issue a Request came from: its number goes into the landing commit as 'Fixes #N'.
  const issue = typeof q.issue === "number" && Number.isInteger(q.issue) ? q.issue : undefined;
  const final = q.issue_final !== false;
  const note = at(source, "landing_note");
  let message: string;
  try {
    message = withLandingNote(
      (await git_(reviewedMessage(git, m, head, ticket, issue, final))) ??
        ticketMessage(field(q, "title"), ticket, issue, final),
      typeof note === "string" ? note : undefined,
    );
  } catch (e) {
    if ((e as Failure).errorCode !== undefined) throw e;
    return { action: "red", manual: true, why: (e as Error).message };
  }
  const headMessage = await git_(git.ok(m, ["show", "-s", "--format=%B", head, "--"]));
  if (old === base && (await git_(git.contains(m, old, head))) && headMessage === message)
    next = head;
  else {
    if (!(await git_(commonHistory(git, m, old, head)))) {
      return {
        action: "red",
        manual: true,
        why: "The new base has an unrelated history. A person decides how to proceed.",
      };
    }
    // A landing an earlier pass staged and never reported is taken as it is: no second merge.
    const prior = staging(q, "");
    let merged = await git_(stagedMerge(git, m, prior, old, head, join(w, "merge"), message));
    if (merged === undefined) {
      // Only colliding new migrations and the migration list: the Queue moves them itself.
      const moved = await git_(
        renumberAtLanding(git, m, old, head, message, join(w, "renumber"), (tree) =>
          stagedTree(git, m, prior, old, message, tree),
        ),
      );
      if (moved === undefined) {
        return {
          action: "red",
          why: "The candidate conflicts with the current base.",
          conflicts: await conflictNamed(git, m, old, head, join(w, "conflict.raw")),
        };
      }
      merged = moved.commit;
      renumbered = true;
      say(renumberNote(moved.renames));
    }
    try {
      next = await singleCandidate(git, m, old, merged, message);
    } catch (e) {
      throw config((e as Error).message);
    }
  }
  const from = await git_(delta(git, m, base, head, join(w, "reviewed.diff")));
  const to = await git_(delta(git, m, old, next, join(w, "candidate.diff")));
  // The rebuilt candidate merged without a conflict (a conflict returned red above). A base that
  // moved over the same files changes the index lines of the diff, not the candidate's own patch:
  // an equal patch-id is the same change, and an unchanged one keeps its acceptance.
  // A renumbered migration is the same change under another number: no recheck, no person.
  const sameDiff =
    renumbered ||
    from.equals(to) ||
    (await samePatch(git, m, [base, head], [old, next], join(w, "patch-id")));
  let conflicts: review.ConflictEvidence = [];
  const accepted = at(source, "person_accepted") === true;
  if (!sameDiff && !accepted) {
    const ev = review.ConflictEvidence.safeParse(at(source, "conflicts") ?? null);
    if (!ev.success) throw config("Invalid conflict evidence.");
    conflicts = await refreshConflictDiffs(git, m, next, ev.data);
  }
  const verified = async () => {
    try {
      await verifyAuthors(git, m, old, next);
      return undefined;
    } catch (e) {
      return { action: "red", why: (e as Error).message };
    }
  };
  // A fast-forward of the very commit the Runner checked, on the same base and profile revision: its checks stand,
  // whether or not the project has rules (checks are commands: they do not read the rules).
  const own = at(source, "checked");
  const run = at(own, "run");
  if (
    !renumbered &&
    sameDiff &&
    next === head &&
    at(own, "head") === next &&
    at(own, "base") === old &&
    at(own, "profile_rev") === at(at(q, "profile"), "rev") &&
    typeof run === "string"
  ) {
    const red = await verified();
    if (red !== undefined) return red;
    await stage(git, m, next, staging(q, next));
    return {
      action: "intent",
      old,
      head: next,
      checks: at(own, "checks") ?? null,
      checked_by: run,
    };
  }
  const job = new Job({
    cfg,
    state,
    addr,
    handoff: h,
    argv: cfg.command,
    managed: false,
    cancel,
    end,
  });
  let checks: Obj[];
  try {
    checks = await job.checks(git, m, old, next);
  } catch (e) {
    throw noWord((e as Error).message);
  } finally {
    rmSync(indexPath(state, h.run.id, "check"), { force: true });
  }
  const failed = checks.find((v) => v.exit !== 0 || v.skipped === true);
  if (failed !== undefined && (sameDiff || accepted || !review.requiresPerson(conflicts))) {
    const text = typeof failed.tail === "string" ? failed.tail : "The command did not pass.";
    return {
      action: "red",
      why: `A candidate check did not pass. ${[...text].slice(0, 600).join("")}`,
      // The whole end of each failed check's output stays with the refusal, for the card.
      checks: checks.filter((v) => v.exit !== 0 || v.skipped === true),
    };
  }
  const red = await verified();
  if (red !== undefined) return red;
  await stage(git, m, next, staging(q, next));
  // A person accepted this resolution: that is its check, so a changed diff lands, not a recheck.
  if (sameDiff || accepted) return { action: "intent", old, head: next, checks };
  return { action: "recheck", old, head: next, checks, conflicts };
}

/** Land entry `q` (its `old`, `head` and `staging_ref` known): the evidence the server records. */
export async function reconcile(
  state: string,
  cfg: RunnerConfig,
  q: Obj,
  endAfterPush: boolean,
): Promise<Obj> {
  const repo = at(q, "repo");
  // The branch the entry lands on: its group's, else the base (which a group's landing never moves).
  const [url, branch] = [field(repo, "url"), groupBranch(q) ?? field(repo, "base")];
  const git = transport(cfg.git_env);
  const m = await git_(useStore(git, cfg, state, field(repo, "name")));
  const [old, head, ref] = [field(q, "old"), field(q, "head"), field(q, "staging_ref")];
  let base = await git_(git.base(m, url, branch));
  if (base === head) return { action: "observed", base, contains_head: true };
  if (base === old && at(q, "read_only") === true) {
    const hold = at(q, "hold_reason");
    throw config(typeof hold === "string" ? hold : delegation.CONSENT_REQUIRED);
  }
  if (base === old) {
    await git_(git.fetchCommit(m, m, ref, head));
    // Only the base moves on the remote, with a lease on the commit that was fetched: if the
    // remote moved since, git refuses and the read-back below sends the entry to be rebuilt.
    const pushed = await updateBase(git, m, await landingRemote(git, m, url), branch, old, head);
    if (endAfterPush) throw fail("client.test", "ended after the base update");
    // No credentials: the push is not run again, and nothing else asks the remote in this pass.
    if (pushed?.credentials) throw noWord(pushed.why);
    try {
      base = await git.base(m, url, branch);
    } catch (e) {
      throw noWord(
        pushed === undefined
          ? (e as Error).message
          : `${pushed.why} Read-back: ${(e as Error).message}`,
      );
    }
    if (base === old) {
      if (pushed?.refused) return { action: "refused", base, why: pushed.why };
      if (pushed !== undefined) throw noWord(pushed.why);
      throw noWord("The remote still holds the expected old SHA.");
    }
  }
  let contains = base === head;
  if (!contains) {
    try {
      contains = await git.contains(m, head, base);
    } catch {
      await git_(git.fetchCommit(m, m, ref, head));
      contains = await git_(git.contains(m, head, base));
    }
  }
  return { action: "observed", base, contains_head: contains };
}
