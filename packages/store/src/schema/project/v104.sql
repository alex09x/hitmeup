/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The release of a group after its merge: one agent Run under the project's
-- release rules. release_started_at is the claim of that Run (one Run per
-- attempt; cleared when it reports), release_attempts counts the Runs,
-- release_steps are the steps the Runs reported as done (a retry does not
-- repeat them), released_at is the success, release_failed_at the failure that
-- waits for a person (its reason is end_note).
ALTER TABLE request_groups ADD COLUMN release_started_at INTEGER;
ALTER TABLE request_groups ADD COLUMN release_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE request_groups ADD COLUMN release_steps TEXT NOT NULL DEFAULT '[]';
ALTER TABLE request_groups ADD COLUMN released_at INTEGER;
ALTER TABLE request_groups ADD COLUMN release_failed_at INTEGER;
