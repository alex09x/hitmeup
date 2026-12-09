/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub fields of a repository binding as the API shows them: none for a
// binding that has no link, no folder, no issue settings and the default mode.
// Otherwise the issue settings are always shown, with their defaults. The folder is a path on the owner's
// machine: it is shown only where the caller says (`withFolder`).

import { DEFAULT_LANDING } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";

export function linkView(
  db: ProjectDb,
  name: string,
  withFolder: boolean,
): Record<string, unknown> {
  const l = workRepoLink(db, name);
  const folder = withFolder ? l?.folder : null;
  if (
    l === null ||
    (l.github === null &&
      folder === null &&
      l.landing === DEFAULT_LANDING &&
      l.trusted_authors.length === 0 &&
      !l.issues_intake &&
      !l.issues_auto)
  ) {
    return {};
  }
  const out: Record<string, unknown> = withFolder
    ? { github: l.github, folder: l.folder, landing: l.landing }
    : { github: l.github, landing: l.landing };
  // The issue settings are always shown, with their defaults, so a client can
  // read them (the default trusted list is the repository's owner).
  out.issues_intake = l.issues_intake;
  out.trusted_authors = l.trusted_authors;
  out.issues_auto = l.issues_auto;
  return out;
}
