/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- What the agent of a plan (shape) Run did, as its machine reported it:
-- the same list as a build Run's (work_run_activity).
CREATE TABLE work_shape_run_activity (
    run_id TEXT NOT NULL REFERENCES work_shape_runs(id),
    n INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT,
    output TEXT,
    PRIMARY KEY (run_id, n)
) STRICT;
CREATE TABLE work_shape_run_activity_sources (
    run_id TEXT PRIMARY KEY REFERENCES work_shape_runs(id),
    source TEXT NOT NULL
) STRICT;
