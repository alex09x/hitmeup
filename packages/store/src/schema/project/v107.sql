/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Flaky tests (CI watcher). A test whose failed CI job passed on the one rerun
-- of the same commit is marked here, once per repository and test name. The
-- first mark makes one Request for the test (`request_id`); later passes of
-- the same test, in any Ticket, only count (`seen`, `last_ticket`).
CREATE TABLE work_flaky_tests (
  repo         TEXT    NOT NULL,
  test         TEXT    NOT NULL,
  request_id   TEXT REFERENCES work_requests(id),
  first_ticket TEXT,
  last_ticket  TEXT,
  seen         INTEGER NOT NULL DEFAULT 1,
  first_at     INTEGER NOT NULL,
  last_at      INTEGER NOT NULL,
  PRIMARY KEY (repo, test)
);
