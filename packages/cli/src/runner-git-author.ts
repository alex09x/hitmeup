/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Whose commits a Run makes (crates/hmu/src/runner_git_author.rs): the
// project's Git author for the candidate (or, for a repository without one,
// the building machine's own git identity), one commit on its checked base,
// and no commit by anyone else or with a co-author or generated line.

import { hostname } from "node:os";
import { dirname } from "node:path";
import { delegation, GitAuthor, gitAuthorError, NEEDED, review } from "@hitmeup/proto";
import { Git, type GitIdentity } from "./runner-git.ts";

/** git for transport only: no identity, so no commit can be made. */
export const transport = (pass: string[]) => new Git(pass);

/** git with the project's author of the candidate (`author` of the hand-off). */
export function forCandidate(pass: string[], author: unknown): Git {
  const parsed = GitAuthor.safeParse(author);
  if (!parsed.success) {
    const shapeOk =
      typeof author === "object" && author !== null && "name" in author && "email" in author;
    throw new Error(shapeOk ? (parsed.error.issues[0]?.message ?? NEEDED) : NEEDED);
  }
  return new Git(pass, parsed.data);
}

/** How long reading the machine's git config may take (ms). */
const IDENTITY_MS = 30_000;

/**
 * The machine's own git identity for the repository `mirror`, as a person's commit in it would
 * get it: its config (local, an `includeIf`, global, system), `author.*` before `user.*`.
 */
export async function machineIdentity(mirror: string): Promise<GitIdentity> {
  const env = { ...process.env };
  // Only this repository and the machine's config, never one that a variable points at.
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_CONFIG"])
    delete env[k];
  // One read of the whole config, within a time limit: the name and the email of one moment.
  const p = Bun.spawn(
    [Bun.which("git") ?? "git", `--git-dir=${mirror}`, "config", "--null", "--list"],
    {
      cwd: dirname(mirror),
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => p.kill("SIGKILL"), IDENTITY_MS);
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]).finally(() => clearTimeout(timer));
  // A config git cannot read is said as git says it, never as a missing identity.
  if (code !== 0)
    throw new Error(
      `the git config of ${hostname()} could not be read: ${err.trim() || `exit ${code}`}`,
    );
  // The last value of a key is the one git uses; set, even to nothing, is what it commits with.
  const seen = new Map<string, string>();
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    // A key with no value (no newline) is set too: to nothing, which git does not commit with.
    const nl = entry.indexOf("\n");
    const [key, value] = nl < 0 ? [entry, ""] : [entry.slice(0, nl), entry.slice(nl + 1).trim()];
    seen.set(key.toLowerCase(), value);
  }
  const either = (a: string, b: string) => seen.get(a) ?? seen.get(b) ?? "";
  const name = either("author.name", "user.name");
  const email = either("author.email", "user.email");
  if (name === "" || email === "") {
    // What git warned of while it read (a config file it could not open) is said too.
    const warned = err.trim() === "" ? "" : ` (git said: ${err.trim().slice(0, 300)})`;
    throw new Error(
      `this repository has no Git author and this machine's git has no identity: set git config --global user.name and user.email on ${hostname()}${warned}`,
    );
  }
  const why = gitAuthorError({ name, email });
  if (why !== undefined) throw new Error(`the git identity of ${hostname()}: ${why}`);
  return { name, email };
}

/**
 * git for a build: the project's author of the hand-off, else (a repository without one) the
 * machine's own identity, which the build's end then reports for the candidate.
 */
export async function forBuild(
  pass: string[],
  author: unknown,
  mirror: string,
): Promise<[Git, GitIdentity | undefined]> {
  if (author !== undefined && author !== null) return [forCandidate(pass, author), undefined];
  const own = await machineIdentity(mirror);
  return [new Git(pass, own), own];
}

/** The commit message of a Ticket's result. */
export function ticketMessage(
  title: string,
  ticket: string,
  issue?: number | null,
  final = true,
): string {
  const bad = (s: string) => /[\n\r\0]/.test(s);
  if (title.trim() === "" || ticket === "" || bad(title) || bad(ticket)) {
    throw new Error("A commit needs a one-line Ticket title and reference.");
  }
  const fixes =
    issue === undefined || issue === null ? "" : `\n${final ? "Fixes" : "Refs"} #${issue}`;
  return `${title}\n\nTicket: ${ticket}${fixes}`;
}

/**
 * `message` with the reviewer's landing `note` once in its body: after the Ticket line, before
 * the Fixes or Refs line. A message that has the note already is returned as it is.
 */
export function withLandingNote(message: string, note: string | undefined): string {
  if (note === undefined) return message;
  const why = review.landingNoteError(note);
  if (why !== undefined) throw new Error(why);
  const text = note.trim();
  const m = /(?:\n(?:Fixes|Refs) #\d+)+$/i.exec(message);
  const [body, issue] = m === null ? [message, ""] : [message.slice(0, m.index), m[0]];
  // Present means a whole paragraph of the body, not a prefix of other text.
  const has = body.endsWith(`\n\n${text}`) || body.includes(`\n\n${text}\n\n`);
  return has ? message : `${body}\n\n${text}${issue}`;
}

/** The reviewed message of `head`, kept on a moved base; undefined when it is not one. */
export async function reviewedMessage(
  git: Git,
  mirror: string,
  head: string,
  ticket: string,
  issue?: number | null,
  final = true,
) {
  let raw = await git.ok(mirror, ["show", "-s", "--format=%B", head, "--"]);
  // The issue line is added once: a message that has it already is read without it.
  const fixes =
    issue === undefined || issue === null ? "" : `\n${final ? "Fixes" : "Refs"} #${issue}`;
  raw = raw.replace(/(?:\n(?:Fixes|Refs) #\d+)+$/gi, "");
  const suffix = `\n\nTicket: ${ticket}`;
  if (!raw.endsWith(suffix)) return undefined;
  // An issue Request keeps the whole reviewed message, body included, and gains the issue line once.
  if (fixes !== "") {
    const title = raw.slice(0, -suffix.length);
    return title.trim() === "" || title.includes("\0") ? undefined : `${raw}${fixes}`;
  }
  try {
    return ticketMessage(raw.slice(0, -suffix.length), ticket, issue);
  } catch {
    return undefined;
  }
}

/** A line below the title that names a co-author or a generating tool. */
function attributed(message: string): boolean {
  return message
    .split("\n")
    .slice(1)
    .some((l) => {
      const t = l.trimStart().toLowerCase();
      return (
        t.startsWith("co-authored-by:") ||
        t.startsWith("generated with ") ||
        t.startsWith("🤖 generated with")
      );
    });
}

/**
 * The message the agent amended its HEAD to: a one-line title, a blank line, a body that may be
 * longer, and the Ticket line last (an issue line may follow it). It throws why a message is refused.
 */
export function amendedMessage(raw: string, ticket: string): string {
  const message = raw.trim();
  const lines = message.split("\n");
  if (message.includes("\0") || (lines[0] ?? "").trim() === "" || (lines[1] ?? "") !== "") {
    throw new Error("The amended commit message needs a one-line title and a blank line after it.");
  }
  if (attributed(message)) {
    throw new Error("The amended commit message has a co-author or generated line.");
  }
  const kept = message.replace(/(?:\n(?:Fixes|Refs) #\d+)+$/gi, "");
  if (!kept.endsWith(`\n\nTicket: ${ticket}`)) {
    throw new Error(`The amended commit message must end with the line "Ticket: ${ticket}".`);
  }
  return message;
}

/** Every commit from `base` to `head` is the identity's own, with no co-author or generated line. */
export async function verifyAuthors(
  git: Git,
  mirror: string,
  base: string,
  head: string,
): Promise<void> {
  const who = git.identity;
  if (who === undefined) throw new Error(NEEDED);
  if (!delegation.sha(base) || !delegation.sha(head)) {
    throw new Error("Git attribution needs full base and candidate commit IDs.");
  }
  if (!(await git.contains(mirror, base, head)))
    throw new Error("The candidate does not descend from its checked base.");
  const commits = await git.ok(mirror, ["rev-list", `${base}..${head}`, "--"]);
  for (const id of commits.split("\n").filter((l) => l !== "")) {
    if (!delegation.sha(id)) throw new Error("Git gave an invalid commit ID.");
    const record = await git.ok(mirror, [
      "show",
      "-s",
      "--no-patch",
      "--format=%an%n%ae%n%cn%n%ce%n%B",
      id,
      "--",
    ]);
    const parts = record.split("\n");
    const fields = parts.slice(0, 4);
    if (fields.join("\n") !== [who.name, who.email, who.name, who.email].join("\n")) {
      throw new Error(
        `Commit ${id} has a different Git author or committer. A clean build from the current base is needed.`,
      );
    }
    if (attributed(parts.slice(4).join("\n")))
      throw new Error(
        `Commit ${id} has a co-author or generated attribution. A clean build is needed.`,
      );
  }
}

/** The exact tree that is checked and reviewed, as one commit with one parent on `base`. */
export async function singleCandidate(
  git: Git,
  mirror: string,
  base: string,
  source: string,
  message: string,
) {
  if (!delegation.sha(base) || !delegation.sha(source)) throw new Error("Invalid candidate input.");
  if (source === base) return base;
  const shape = await git.ok(mirror, ["show", "-s", "--format=%P%n%B", source, "--"]);
  if (shape === `${base}\n${message}`) {
    try {
      await verifyAuthors(git, mirror, base, source);
      return source;
    } catch {
      // Made again below.
    }
  }
  const tree = await git.ok(mirror, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${source}^{tree}`,
  ]);
  return git.ok(mirror, ["commit-tree", tree, "-p", base, "-m", message]);
}

/** A kept candidate before its push: the identity's own, one commit on its checked base. */
export async function checkCandidate(
  git: Git,
  mirror: string,
  base: string,
  head: string,
): Promise<void> {
  await verifyAuthors(git, mirror, base, head);
  if (head !== base && (await git.ok(mirror, ["show", "-s", "--format=%P", head, "--"])) !== base) {
    throw new Error("The candidate must be one commit on its checked base. A new build is needed.");
  }
}
