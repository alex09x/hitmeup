/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
ALTER TABLE work_repos ADD COLUMN author_name TEXT;
ALTER TABLE work_repos ADD COLUMN author_email TEXT;
CREATE TABLE work_git_authors (
    run_id TEXT PRIMARY KEY REFERENCES work_runs(id),
    name TEXT NOT NULL,
    email TEXT NOT NULL
) STRICT;
