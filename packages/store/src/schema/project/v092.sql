/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- A project repository on GitHub. All three columns are added to the
-- repository binding; a binding with no GitHub link keeps its rows as they are.
-- github: the canonical link https://github.com/<owner>/<name>, or NULL;
-- folder: the working folder on the owner's machine, or NULL;
-- landing: how an accepted Ticket lands: direct (direct push), pr_green (PR,
--   land on green checks), pr_person (PR, merged by a person) or branch
--   (branch only).
-- work_queue.landing: the mode chosen for the entry's Ticket; NULL means the
-- repository's mode.
ALTER TABLE work_repos ADD COLUMN github TEXT;
ALTER TABLE work_repos ADD COLUMN folder TEXT;
ALTER TABLE work_repos ADD COLUMN landing TEXT NOT NULL DEFAULT 'direct'
  CHECK (landing IN ('direct','pr_green','pr_person','branch'));
ALTER TABLE work_queue ADD COLUMN landing TEXT
  CHECK (landing IS NULL OR landing IN ('direct','pr_green','pr_person','branch'));
