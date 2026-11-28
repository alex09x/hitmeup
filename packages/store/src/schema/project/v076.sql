/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The run is a work_runs row or a work_shape_runs row.
CREATE TABLE work_run_routes (
    run_id TEXT PRIMARY KEY,
    route TEXT NOT NULL
) STRICT;
