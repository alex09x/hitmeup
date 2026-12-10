/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The release workflow on a tag (CI watcher). `release_tag` is the tag the
-- release Run reported; the watcher reads the workflow runs of that tag.
-- A successful run gives `release_published_at` and `release_url` (the release
-- link); a failed run gives `release_run_url` and `release_workflow_why`, and
-- the group waits for a person (`release_failed_at`) as for a failed release.
ALTER TABLE request_groups ADD COLUMN release_tag TEXT;
ALTER TABLE request_groups ADD COLUMN release_url TEXT;
ALTER TABLE request_groups ADD COLUMN release_published_at INTEGER;
ALTER TABLE request_groups ADD COLUMN release_run_url TEXT;
ALTER TABLE request_groups ADD COLUMN release_workflow_why TEXT;
