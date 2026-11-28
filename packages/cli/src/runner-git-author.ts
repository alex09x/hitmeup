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
// project's Git author for the candidate, one commit on its checked base,
// and no commit by anyone else or with a co-author or generated line.

import { delegation, GitAuthor, NEEDED } from "@hitmeup/proto";
import { Git } from "./runner-git.ts";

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

/** The commit message of a Ticket's result. */
export function ticketMessage(title: string, ticket: string): string {
  const bad = (s: string) => /[\n\r\0]/.test(s);
  if (title.trim() === "" || ticket === "" || bad(title) || bad(ticket)) {
    throw new Error("A commit needs a one-line Ticket title and reference.");
  }
  return `${title}\n\nTicket: ${ticket}`;
}

/** The reviewed message of `head`, kept on a moved base; undefined when it is not one. */
export async function reviewedMessage(git: Git, mirror: string, head: string, ticket: string) {
  const raw = await git.ok(mirror, ["show", "-s", "--format=%B", head, "--"]);
  const suffix = `\n\nTicket: ${ticket}`;
  if (!raw.endsWith(suffix)) return undefined;
  try {
    return ticketMessage(raw.slice(0, -suffix.length), ticket) === raw ? raw : undefined;
  } catch {
    return undefined;
  }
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
    const body = parts.slice(4).join("\n");
    const tagged = body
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
    if (tagged)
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
