/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- A red period says what the watcher knew of it: rerun is 1 when the failed jobs of a red head
-- were rerun once and failed again, pr_passed is 1 when a red head passed in a pull_request run;
-- rerun_sha and pr_passed_sha name the head each fact was reported for. The facts stay for the
-- period (a newer red head that reports neither keeps them) and after it, until the next one. The
-- rows made before have 0 and no head for both.
ALTER TABLE ci_base ADD COLUMN rerun INTEGER NOT NULL DEFAULT 0 CHECK (rerun IN (0, 1));
ALTER TABLE ci_base ADD COLUMN pr_passed INTEGER NOT NULL DEFAULT 0 CHECK (pr_passed IN (0, 1));
ALTER TABLE ci_base ADD COLUMN rerun_sha TEXT CHECK ((rerun_sha IS NULL) = (rerun = 0));
ALTER TABLE ci_base ADD COLUMN pr_passed_sha TEXT CHECK ((pr_passed_sha IS NULL) = (pr_passed = 0));
-- The head of a base branch whose failed jobs the watcher is rerunning once: one row per
-- repository. While the row stands for the branch and was refreshed within the limit the store
-- keeps (30 minutes), the Queue admits, claims and lands no Ticket on that base. The next green
-- or red report of the base removes it; the ci_base row is not changed by it.
CREATE TABLE ci_base_rerun (
  repo TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  refreshed_at INTEGER NOT NULL
);
