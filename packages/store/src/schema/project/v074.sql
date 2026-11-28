/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Keep the execution mode of past runs. An enrollment authorizes a device;
-- its old configuration is no evidence for how a new process was launched.
ALTER TABLE work_runs RENAME COLUMN mode TO previous_mode;
ALTER TABLE work_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'plain'
    CHECK (mode IN ('plain','isolated','unconfined'));
UPDATE work_runs SET mode=previous_mode;
ALTER TABLE work_runs DROP COLUMN previous_mode;

ALTER TABLE work_runners DROP COLUMN mode;
