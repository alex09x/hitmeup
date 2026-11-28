/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- What the agent of a Run did, as its machine reported it.
CREATE TABLE work_run_activity (
    run_id TEXT NOT NULL REFERENCES work_runs(id),
    n INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT,
    PRIMARY KEY (run_id, n)
) STRICT;
-- Where the list comes from; 'none' when the program gives no events.
CREATE TABLE work_run_activity_sources (
    run_id TEXT PRIMARY KEY REFERENCES work_runs(id),
    source TEXT NOT NULL
) STRICT;
