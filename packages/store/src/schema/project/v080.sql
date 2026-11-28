/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
CREATE TABLE work_run_usage (
    run_id TEXT PRIMARY KEY REFERENCES work_runs(id),
    used INTEGER NOT NULL,
    size INTEGER NOT NULL,
    cost_amount REAL,
    cost_currency TEXT
) STRICT;
CREATE TABLE work_shape_run_usage (
    run_id TEXT PRIMARY KEY REFERENCES work_shape_runs(id),
    used INTEGER NOT NULL,
    size INTEGER NOT NULL,
    cost_amount REAL,
    cost_currency TEXT
) STRICT;
