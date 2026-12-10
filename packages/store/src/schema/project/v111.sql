/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The Queue of a repository reports that it removed the Run branches
-- (hmu/<ticket>/<run>) of a closed Request. A Request reported cleaned for a
-- repository is not listed for it again.
CREATE TABLE work_branches_cleaned (
  request_id TEXT NOT NULL REFERENCES work_requests(id),
  repo TEXT NOT NULL COLLATE NOCASE,
  cleaned_at INTEGER NOT NULL,
  cleaned_by TEXT NOT NULL,
  PRIMARY KEY (request_id, repo)
) STRICT;
