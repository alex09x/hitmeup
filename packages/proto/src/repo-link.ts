/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project repository that lives on GitHub: the link to it, the working
// folder on the owner's machine, and how an accepted Ticket lands. There is no
// Rust counterpart; all of them are optional fields of the repository shapes.

import { z } from "zod";

/** The four ways an accepted Ticket lands, by their wire names. */
export const LANDING_MODES = ["direct", "pr_green", "pr_person", "branch"] as const;
export type LandingMode = (typeof LANDING_MODES)[number];

/** The mode of a repository (and of a Ticket) when none was chosen. */
export const DEFAULT_LANDING: LandingMode = "direct";

export const LANDING_ERROR =
  "Choose a landing mode: direct (direct push), pr_green (PR, land on green checks), " +
  "pr_person (PR, merged by a person) or branch (branch only).";

export const LandingMode = z.enum(LANDING_MODES, { error: LANDING_ERROR });

export const GITHUB_LINK_ERROR =
  "Enter a GitHub repository as owner/name or as https://github.com/<owner>/<name>.";

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?";
const NAME = "[A-Za-z0-9._-]{1,100}?";
const LINK = new RegExp(`^(?:https://github\\.com/)?(${OWNER})/(${NAME})(?:\\.git)?/?$`, "i");

/** The owner and name of a GitHub repository link and its one canonical form. */
export interface GitHubRepo {
  owner: string;
  name: string;
  /** `https://github.com/<owner>/<name>`: lower case, no `.git`, no trailing slash. */
  link: string;
}

/**
 * Read `s`: `https://github.com/<owner>/<name>` or `<owner>/<name>`, with
 * `.git` or a trailing slash or both. Any other host, scheme, port, user, query, fragment or path
 * is not a link. GitHub ignores the case of owners and names, so both come
 * out in lower case: the case variants of one repository have one link.
 */
export function parseGitHubRepo(s: string): GitHubRepo | undefined {
  const m = LINK.exec(s);
  const owner = m?.[1]?.toLowerCase();
  const name = m?.[2]?.toLowerCase();
  const reserved = name === undefined || [".", "..", ".git"].includes(name);
  if (owner === undefined || name === undefined || reserved) return undefined;
  return { owner, name, link: `https://github.com/${owner}/${name}` };
}

/** Whether two links name the same repository (their canonical links are equal). */
export function sameGitHubRepo(a: string, b: string): boolean {
  const x = parseGitHubRepo(a);
  const y = parseGitHubRepo(b);
  return x !== undefined && y !== undefined && x.link === y.link;
}

/** A GitHub repository link; its value is the canonical link. */
export const GitHubRepoLink = z.string().transform((s, ctx) => {
  const r = parseGitHubRepo(s);
  if (r === undefined) {
    ctx.addIssue({ code: "custom", message: GITHUB_LINK_ERROR });
    return z.NEVER;
  }
  return r.link;
});

export const FOLDER_ERROR =
  "Enter the folder as an absolute path (or one starting with ~/) of up to 1024 bytes on one line.";

const encoder = new TextEncoder();

/** The working folder on the machine: absolute, or under the home folder (`~/`). */
export function folderError(s: string): string | undefined {
  const ok =
    s !== "" &&
    s === s.trim() &&
    encoder.encode(s).length <= 1024 &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
    !/[\u0000-\u001f\u007f]/.test(s) &&
    (s === "~" || s.startsWith("~/") || s.startsWith("/"));
  return ok ? undefined : FOLDER_ERROR;
}

export const RepoFolder = z.string().refine((s) => folderError(s) === undefined, FOLDER_ERROR);

export const GITHUB_LOGIN_ERROR =
  "Enter GitHub logins: letters, digits and single hyphens, up to 39 characters (a bot ends in [bot]).";

/** The most trusted authors a project lists. */
export const MAX_TRUSTED_AUTHORS = 100;

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/;

/** A GitHub login in the one form it is kept in (lower case), or undefined when it is not a login. */
export function parseGitHubLogin(s: string): string | undefined {
  return LOGIN.test(s) ? s.toLowerCase() : undefined;
}

/** A GitHub login; its value is the lower-case form (GitHub ignores the case of logins). */
export const GitHubLogin = z.string().transform((s, ctx) => {
  const login = parseGitHubLogin(s);
  if (login === undefined) {
    ctx.addIssue({ code: "custom", message: GITHUB_LOGIN_ERROR });
    return z.NEVER;
  }
  return login;
});

/**
 * The optional fields a repository shape has for a GitHub project: spread
 * into a `z.strictObject({...RepoLinkFields, ...})`. `null` clears a field.
 * `trusted_authors: null` goes back to the default, the owner of the linked
 * repository; `[]` trusts nobody.
 */
export const RepoLinkFields = {
  github: GitHubRepoLink.nullish(),
  folder: RepoFolder.nullish(),
  landing: LandingMode.nullish(),
  issues_intake: z.boolean().nullish(),
  trusted_authors: z.array(GitHubLogin).max(MAX_TRUSTED_AUTHORS).nullish(),
  issues_auto: z.boolean().nullish(),
};

export const RepoLink = z.strictObject(RepoLinkFields);
export type RepoLink = z.infer<typeof RepoLink>;
