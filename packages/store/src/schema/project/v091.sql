/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The rules of the project: one editable text and the knowledge-base entry keys it names
-- (a JSON array of slugs; the server never reads the entries), and the history of
-- their changes. A project with no row has no rules.
-- project_rules: the current rules (one row, id 1); revision is the number of
-- the last revision.
-- project_rules_revisions: append-only; one row for each change: who (author),
-- when (created_at, unix ms), and the text and keys as they were saved.
CREATE TABLE project_rules (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  text TEXT NOT NULL,
  keys TEXT NOT NULL,
  author TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE project_rules_revisions (
  revision INTEGER PRIMARY KEY CHECK (revision >= 1),
  text TEXT NOT NULL,
  keys TEXT NOT NULL,
  author TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER project_rules_revisions_no_update BEFORE UPDATE ON project_rules_revisions
BEGIN SELECT RAISE(ABORT, 'rules revisions are append-only'); END;
CREATE TRIGGER project_rules_revisions_no_delete BEFORE DELETE ON project_rules_revisions
BEGIN SELECT RAISE(ABORT, 'rules revisions are append-only'); END;
