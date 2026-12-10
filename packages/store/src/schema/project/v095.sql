/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The knowledge-base entries of the project's rules the machine could not fetch for a
-- coordinator job, each with its reason: kept whole, apart from the job's note.
ALTER TABLE work_ask_jobs ADD COLUMN rules_missing TEXT;
