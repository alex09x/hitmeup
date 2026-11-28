/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The owner's Git identity for the commits a machine makes for a repository
// (crates/hitmeup-proto/src/git_author.rs).

import { z } from "zod";

export const NEEDED =
  "The project owner must set the Git author name and email for this repository.";
export const REBUILD =
  "This candidate predates the repository Git author. A new build is required before landing.";

const encoder = new TextEncoder();
const UNSAFE = /[\p{Cc}\u{61c}\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2060}-\u{206f}\u{feff}<>]/u;
const safe = (s: string, maxBytes: number) =>
  s !== "" && encoder.encode(s).length <= maxBytes && s === s.trim() && !UNSAFE.test(s);

export const GitAuthorShape = z.strictObject({ name: z.string(), email: z.string() });
export type GitAuthor = z.infer<typeof GitAuthorShape>;

/** The first rule `a` breaks, in the Rust words; undefined if none. */
export function gitAuthorError(a: GitAuthor): string | undefined {
  if (!safe(a.name, 128)) return "Enter a Git author name of up to 128 bytes on one line.";
  const at = a.email.indexOf("@");
  const valid = at > 0 && at < a.email.length - 1 && !a.email.slice(at + 1).includes("@");
  if (!safe(a.email, 254) || /\s/.test(a.email) || !valid) {
    return "Enter a Git author email such as name@example.org.";
  }
  return undefined;
}

export const GitAuthor = GitAuthorShape.superRefine((a, ctx) => {
  const e = gitAuthorError(a);
  if (e) ctx.addIssue({ code: "custom", message: e });
});
