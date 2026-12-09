/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Work settings, project layer: the project's overrides of the server's
-- global defaults; a key without a row inherits the global value. The value
-- is JSON. The fix rounds a project set (meta work.max_fix_rounds, 1 to 5)
-- become its override of the failed reviews before escalation: one more
-- than the fix rounds, as the failed review after the last round escalates.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
) STRICT;
-- The value is read as the fix rounds' integer parser read it: digits with an
-- optional sign (so `004` and `+4` are 4), kept when it is from 1 to 5.
INSERT INTO settings(key, value, updated_at, updated_by)
  SELECT 'review_failures_before_escalation', CAST(n + 1 AS TEXT),
         CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), NULL
    FROM (SELECT CASE WHEN substr(value, 1, 1) = '-' THEN -CAST(d AS INTEGER)
                      ELSE CAST(d AS INTEGER) END AS n
            FROM (SELECT value,
                         CASE WHEN substr(value, 1, 1) IN ('+', '-') THEN substr(value, 2)
                              ELSE value END AS d
                    FROM meta
                   WHERE key = 'work.max_fix_rounds')
           WHERE d <> '' AND d NOT GLOB '*[^0-9]*')
   WHERE n BETWEEN 1 AND 5;
DELETE FROM meta WHERE key = 'work.max_fix_rounds';
