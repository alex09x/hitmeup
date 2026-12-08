/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new project's intake: the owner names a repository (a URL or a path on
// their machine), the machine reads it and answers what the New project form
// is filled with, all of it editable before anything is created. No checks
// (the agents decide what to check) and no Git author (the machine's git
// config signs the commits).

import { z } from "zod";
import { LandingMode } from "./repo-link.ts";

/** The longest a project's display name and description may be (as POST /v1/projects takes them). */
export const INTAKE_NAME_MAX = 64;
export const INTAKE_DESCRIPTION_MAX = 300;

/** What the owner asks the intake of: a repository URL or a path on the machine. */
export const IntakeSource = z
  .string()
  .trim()
  .min(1, "Enter a repository: a GitHub URL or a path on your machine.")
  .max(500, "The repository is at most 500 characters.")
  .refine((s) => !/[\p{Cc}]/u.test(s), "The repository is one line.")
  // A password or token in the address would be kept in the clone and could be read: never taken.
  .refine(
    (s) =>
      (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(s) || /^ssh:\/\/[^:/?#@]+@/i.test(s)) &&
      !/^[a-z][a-z0-9+.-]*:\/\/[^?#]*[?#]/i.test(s),
    "Leave the password, token or query out of the repository's address: the machine signs in with its own Git credentials.",
  );

/**
 * What the machine answers: the form's fields, and what of it could not be made. (A machine of
 * an earlier version may still send an `author`: taken and dropped, never kept or shown.)
 */
export const IntakeAnswer = z
  .strictObject({
    author: z.unknown().optional(),
    /** The project's name as the list shows it (in characters, as POST /v1/projects counts). */
    name: z.string().refine((s) => [...s].length <= INTAKE_NAME_MAX, "The name is too long."),
    /** One or two sentences in English; empty when the agent made none. */
    description: z
      .string()
      .refine((s) => [...s].length <= INTAKE_DESCRIPTION_MAX, "The description is too long."),
    /** The repository's default branch, if found. */
    base: z.string().max(100).nullable(),
    /** Why the name or the description is only what the files gave (the agent did not answer), if so. */
    note: z.string().max(500).nullable(),
    // Only a GitHub link adds these (a plain path or address answers without them).
    /** The folder of the clone found, or the proposed one to clone into; null when none is proposed. */
    folder: z.string().max(1024).nullable().optional(),
    /** `existing`: the folder is a clone found; `will_clone`: it is proposed and made when the project is created. */
    clone: z.enum(["existing", "will_clone"]).nullable().optional(),
    /** The other clones or worktrees of the repository found, for the owner to choose from. */
    others: z.array(z.string().max(1024)).max(50).optional(),
    /** The landing mode the base branch's rules suggest, with a short reason. */
    landing: z
      .strictObject({ mode: LandingMode, reason: z.string().max(300) })
      .nullable()
      .optional(),
  })
  .transform(({ author: _dropped, ...rest }) => rest);
export type IntakeAnswer = z.output<typeof IntakeAnswer>;

/** The machine's result: the answer, or why the repository could not be read at all. */
export const IntakeResult = z.union([
  z.strictObject({ ok: z.literal(true), answer: IntakeAnswer }),
  z.strictObject({ ok: z.literal(false), why: z.string().min(1).max(500) }),
]);
export type IntakeResult = z.infer<typeof IntakeResult>;

/** An intake as the owner sees it. */
export type IntakeView = {
  id: string;
  source: string;
  state: "waiting" | "running" | "done";
  result: IntakeResult | null;
};
