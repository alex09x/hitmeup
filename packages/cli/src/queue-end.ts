/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's part in the end of a group (no Rust counterpart). A pass asks
// the server what each group of its repository needs, and does that one step:
//   diff          read the group branch against the base from Git and report it
//                 (the review agent judges it; nothing else happens until it passed);
//   pr            the review passed: open the group's one PR from the group
//                 branch (an open one is the PR; never a second), report it;
//   ci            poll the checks of the reviewed head: green is reported, a
//                 failing check is reported with what it says, pending waits;
//   merge         merge the PR into the base once (a PR that is merged is not
//                 merged again; with the landing mode of a person, the person
//                 merges and the Queue only reads it), report the merge;
//             (a refusal is reported as merge_refused with its reason);
//   sync          bring a PR that is behind its base up to date (queue-end-sync.ts);
//   close_issues  close each GitHub issue of the group, report each;
//   delete_branch the group ended with all Requests cancelled and no PR: delete
//                 its branch (a group branch only, never the base), report it.
// The server holds where the group stands, so a Queue that stopped between
// two steps does the same step again after a restart and changes nothing.

import { groups } from "@hitmeup/proto";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { deleteGroupBranch } from "./queue-end-delete.ts";
import { reportRefusal, syncStep } from "./queue-end-sync.ts";

type Obj = Record<string, unknown>;

/** Git, as the end of a group needs it. */
export interface EndGit {
  /** The group branch and the base as they are on the remote now (fetched). */
  heads(branch: string): Promise<{ base: string; head: string }>;
  /** The whole change of `head` since it left `base`, as text. */
  diff(base: string, head: string): Promise<string>;
  /** The paths changed between `old` and `head`. */
  files(old: string, head: string): Promise<string[]>;
  oversizedAtBase?(base: string, head: string): Promise<string[]>;
  /** Delete the branch in the Queue's store and on the remote; fine when it is already gone. */
  deleteBranch?(branch: string): Promise<void>;
  /** The paths on which `head` and `base` conflict. */
  conflicts?(base: string, head: string): Promise<string[]>;
}

/** GitHub, as the end of a group needs it. */
export interface EndGithub {
  findOpenPull(head: string): Promise<{ number: number; url: string; headSha: string } | undefined>;
  openPull(a: {
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string; headSha: string }>;
  branchRules(branch: string): Promise<{ requiredChecks: string[] }>;
  /** The names of every check the commit has reported so far. */
  checkNames(sha: string): Promise<string[]>;
  checkState(
    sha: string,
    required: string[],
  ): Promise<{ state: "pending" | "green" | "red"; failing: string[] }>;
  failureNotes(sha: string): Promise<string>;
  pullState(number: number): Promise<{ state: "open" | "merged" | "closed"; base: string }>;
  /** Merge only if the PR's head is still `sha`, the head that was reviewed and tested. */
  mergePull(number: number, title: string, sha: string): Promise<string>;
  /** Ask GitHub to merge the base into the PR's branch (asynchronous), only while its head is `expected`. */
  updateBranch(
    number: number,
    expected: string,
  ): Promise<{ result: "accepted" | "conflict" | "moved"; detail: string }>;
  /** The head commit of a PR that is merged: what was merged. */
  mergedHead(number: number): Promise<string>;
  /** The merge commit of a PR that is merged. */
  mergedSha(number: number): Promise<string>;
  closeIssue(number: number): Promise<void>;
}

/** What one pass of the end steps works with. */
export interface EndIo {
  /** A signed-in call to the server's Queue routes (`path` after the root). */
  call(path: string, body: unknown): Promise<Obj>;
  repo: string;
  git: EndGit;
  github: EndGithub;
  say(text: string): void;
}

export interface Job {
  code: string;
  branch: string;
  action: string;
  head: string | null;
  /** The head and base the group had when it was found behind (a sync step). */
  sync: { old_head: string; base_sha: string } | null;
  pr_number: number | null;
  landed: { ticket: string; old: string; head: string }[];
  requests: { code: string; title: string; issue_number: number | null }[];
  issues: number[];
  landing: string;
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw new Error(`The server's group job has no ${what}.`);
  return v;
};

function jobOf(raw: unknown): Job {
  const list = (k: string) => (Array.isArray(at(raw, k)) ? (at(raw, k) as unknown[]) : []);
  const head = at(raw, "head");
  const pr = at(raw, "pr_number");
  return {
    code: str(at(raw, "code"), "code"),
    branch: str(at(raw, "branch"), "branch"),
    action: str(at(raw, "action"), "action"),
    head: typeof head === "string" ? head : null,
    sync:
      typeof at(at(raw, "sync"), "old_head") === "string" &&
      typeof at(at(raw, "sync"), "base_sha") === "string"
        ? {
            old_head: at(at(raw, "sync"), "old_head") as string,
            base_sha: at(at(raw, "sync"), "base_sha") as string,
          }
        : null,
    pr_number: typeof pr === "number" ? pr : null,
    landed: list("landed").map((l) => ({
      ticket: str(at(l, "ticket"), "ticket"),
      old: str(at(l, "old"), "old"),
      head: str(at(l, "head"), "head"),
    })),
    requests: list("requests").map((r) => ({
      code: str(at(r, "code"), "request code"),
      title: str(at(r, "title"), "request title"),
      issue_number:
        typeof at(r, "issue_number") === "number" ? (at(r, "issue_number") as number) : null,
    })),
    issues: list("issues").filter((n): n is number => typeof n === "number"),
    landing: typeof at(raw, "landing") === "string" ? (at(raw, "landing") as string) : "direct",
  };
}

/** The title of the group's PR. */
export const pullTitle = (j: Pick<Job, "code" | "requests">): string =>
  line(`Group ${j.code}: ${j.requests.map((r) => r.title).join("; ")}`, 200);

/** The PR's text: the Requests with their issues. The issues are closed after the merge, not by the PR. */
export function pullText(j: Pick<Job, "code" | "requests">): string {
  const rows = j.requests.map((r) => {
    const issue = r.issue_number === null ? "" : ` (#${r.issue_number})`;
    return `- ${r.code}: ${r.title}${issue}`;
  });
  return `Group ${j.code}: ${j.requests.length} Request${j.requests.length === 1 ? "" : "s"}, reviewed as a whole.\n\n${rows.join("\n")}\n`;
}

/** Path-like words of a check's output, for the server to match against what each Ticket touched. */
export function pathsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(
    /(?:^|[\s"'(`:])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,8})(?=[\s"'):,.`]|$)/gm,
  )) {
    const p = (m[1] ?? "").replace(/^\.\//, "");
    if (p.length > 2 && p.length <= 500) out.add(p);
    if (out.size >= 200) break;
  }
  return [...out];
}

/** The whole diff or nothing: a review of a cut diff would approve changes nobody saw. */
function whole(text: string): string {
  if (text.length > groups.MAX_REVIEW_DIFF) {
    throw new Error(
      `The group's whole change is longer than ${groups.MAX_REVIEW_DIFF} bytes; it cannot be reviewed as a whole, so a person decides.`,
    );
  }
  return text;
}

export async function report(io: EndIo, j: Job, body: Obj): Promise<void> {
  await io.call(`/groups/${encodeURIComponent(j.code)}/report`, { repo: io.repo, report: body });
}

/** Read the group's whole change from Git and report it: the review is asked for. */
async function readDiff(io: EndIo, j: Job): Promise<void> {
  const { base: baseSha, head } = await io.git.heads(j.branch);
  const files = new Map<string, Set<string>>();
  for (const l of j.landed) {
    const set = files.get(l.ticket) ?? new Set<string>();
    for (const f of await io.git.files(l.old, l.head)) set.add(f);
    files.set(l.ticket, set);
  }
  const diff = whole(await io.git.diff(baseSha, head));
  const oversized = await io.git.oversizedAtBase?.(baseSha, head);
  await report(io, j, {
    kind: "diff",
    head,
    diff,
    tickets: [...files].map(([ticket, set]) => ({ ticket, files: [...set].slice(0, 5_000) })),
    ...(oversized === undefined ? {} : { oversized_at_base: oversized }),
  });
  io.say(`${j.code}: the whole change at ${head.slice(0, 12)} is ready for the group review`);
}

/** Open the group's PR, only for the head the review passed on. */
async function openPr(io: EndIo, j: Job, base: string): Promise<void> {
  if (j.head === null) return;
  const { head } = await io.git.heads(j.branch);
  if (head !== j.head) {
    io.say(`${j.code}: the group branch moved after the review; the PR waits for a new review`);
    return;
  }
  const pr =
    (await io.github.findOpenPull(j.branch)) ??
    (await io.github.openPull({
      head: j.branch,
      base,
      title: pullTitle(j),
      body: pullText(j),
    }));
  await report(io, j, { kind: "pr", head: j.head, number: pr.number, url: pr.url });
  io.say(`${j.code}: PR ${pr.url} is open for ${j.head.slice(0, 12)}`);
}

/** The checks a head had when the Queue first looked at it (a base with no required checks). */
const firstSeen = new Map<string, string[]>();

/**
 * The checks the group's CI needs: the base branch's required ones; with none
 * configured, those the head had at its first report. Undefined: that first
 * report is only now taken, and the checks wait for the next pass.
 */
async function expected(io: EndIo, head: string, base: string): Promise<string[] | undefined> {
  const required = (await io.github.branchRules(base)).requiredChecks;
  if (required.length > 0) return required;
  const known = firstSeen.get(head);
  if (known !== undefined) return known;
  const names = await io.github.checkNames(head);
  if (names.length > 0) {
    if (firstSeen.size > 200) firstSeen.clear();
    firstSeen.set(head, names);
  }
  return undefined;
}

/** Ask the checks of the reviewed head; false while they are pending. */
async function checks(io: EndIo, j: Job, base: string): Promise<boolean> {
  if (j.head === null) return false;
  // Green needs every expected check reported and successful and no reported
  // check pending or failed: an empty list of expected checks is never green.
  const need = await expected(io, j.head, base);
  const mine = need === undefined ? undefined : await io.github.checkState(j.head, need);
  const every = await io.github.checkState(j.head, []);
  const failing = [...new Set([...(mine?.failing ?? []), ...every.failing])];
  const waits =
    mine === undefined ||
    mine.state === "pending" ||
    every.state === "pending" ||
    need?.length === 0;
  let state: "pending" | "green" | "red" = "green";
  if (failing.length > 0) state = "red";
  else if (waits) state = "pending";
  const st = { state, failing };
  if (st.state === "pending") {
    io.say(`${j.code}: waiting for the checks of ${j.head.slice(0, 12)}`);
    return false;
  }
  if (st.state === "green") {
    await report(io, j, { kind: "ci_green", head: j.head });
    io.say(`${j.code}: the checks of ${j.head.slice(0, 12)} are green`);
    return true;
  }
  const notes = await io.github.failureNotes(j.head).catch(() => "");
  const why = line(
    `GitHub check${st.failing.length === 1 ? "" : "s"} failed on ${j.head.slice(0, 12)}: ${st.failing.join(", ")}${notes === "" ? "" : `. ${notes}`}`,
    1_900,
  );
  await report(io, j, { kind: "ci_red", head: j.head, why, files: pathsIn(notes) });
  io.say(`${j.code}: ${line(why, 300)}; the problem goes back to the Ticket it concerns`);
  return true;
}

/** Merge the PR once, or read that it was merged; false while it waits for a person. */
async function merge(io: EndIo, j: Job, base: string): Promise<boolean> {
  if (j.pr_number === null) return false;
  const st = await io.github.pullState(j.pr_number);
  if (st.base !== base) {
    // Retargeted: neither a merge nor an existing merge is into the group's base.
    const why = `PR #${j.pr_number} targets ${st.base}, not the base ${base}; a person decides`;
    await report(io, j, { kind: "stopped", why: line(why, 500) });
    io.say(`${j.code}: ${why}`);
    return false;
  }
  let sha: string;
  if (st.state === "merged") {
    // Merged already (by us before a restart, or by a person): its merge commit is read, nothing is merged again.
    // Only the tested head is accepted: a person may have pushed more and merged after CI passed.
    const merged = await io.github.mergedHead(j.pr_number);
    if (j.head === null || merged !== j.head) {
      const why = `PR #${j.pr_number} was merged at head ${merged.slice(0, 12)}, not the tested head ${j.head === null ? "(none)" : j.head.slice(0, 12)}; a person decides`;
      await report(io, j, { kind: "stopped", why: line(why, 500) });
      io.say(`${j.code}: ${why}`);
      return false;
    }
    sha = await io.github.mergedSha(j.pr_number);
  } else if (st.state === "closed") {
    io.say(`${j.code}: the PR #${j.pr_number} was closed without a merge; a person decides`);
    return false;
  } else if (j.landing === "pr_person" || j.landing === "branch") {
    io.say(`${j.code}: PR #${j.pr_number} waits for a person to merge it`);
    return false;
  } else {
    const open = await io.github.findOpenPull(j.branch);
    if (j.head === null || open === undefined || open.headSha !== j.head) {
      const now = open === undefined ? "(no open PR)" : open.headSha.slice(0, 12);
      io.say(
        `${j.code}: the PR's head ${now} is not the tested head ${j.head === null ? "(none)" : j.head.slice(0, 12)}; it is not merged`,
      );
      return false;
    }
    try {
      sha = await io.github.mergePull(j.pr_number, pullTitle(j), j.head);
    } catch (e) {
      // A refusal is reported with its reason, not only thrown; anything else still throws.
      if (await reportRefusal(io, j, (b) => report(io, j, b), e)) return true;
      throw e;
    }
  }
  await report(io, j, { kind: "merged", sha });
  io.say(`${j.code}: merged into the base at ${sha.slice(0, 12)}`);
  return true;
}

async function closeIssues(io: EndIo, j: Job): Promise<boolean> {
  for (const n of j.issues) {
    await io.github.closeIssue(n);
    await report(io, j, { kind: "issue_closed", number: n });
    io.say(`${j.code}: issue #${n} is closed`);
  }
  return j.issues.length > 0;
}

/**
 * One pass over the groups of the repository: the next step of each. A group
 * whose step fails does not hold back the others; the first failure is thrown
 * at the end so the Queue says so and tries again. How many steps were done.
 */
export async function endGroups(
  head: Omit<EndIo, "git" | "github">,
  tools: () => Promise<Pick<EndIo, "git" | "github">>,
): Promise<number> {
  const reply = await head.call("/groups", { repo: head.repo });
  const list = at(reply, "jobs");
  const base = at(at(reply, "repo"), "base");
  if (!Array.isArray(list) || list.length === 0 || typeof base !== "string") return 0;
  // Git and GitHub are only reached when a group needs a step.
  const io: EndIo = { ...head, ...(await tools()) };
  let done = 0;
  let failed: unknown;
  for (const raw of list) {
    const j = jobOf(raw);
    try {
      const steps: Record<string, () => Promise<boolean>> = {
        diff: async () => (await readDiff(io, j), true),
        pr: async () => (await openPr(io, j, base), true),
        ci: () => checks(io, j, base),
        merge: () => merge(io, j, base),
        sync: () => syncStep(io, j, (b) => report(io, j, b)),
        close_issues: () => closeIssues(io, j),
        delete_branch: () => deleteGroupBranch(io, j, base),
      };
      if (await steps[j.action]?.()) done++;
    } catch (e) {
      failed ??= e;
      io.say(`${j.code}: the ${j.action} step waits. ${line((e as Error).message, 400)}`);
    }
  }
  if (failed !== undefined && done === 0) throw failed;
  return done;
}
