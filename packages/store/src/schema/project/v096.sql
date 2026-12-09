/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- GitHub issues as Requests.
-- work_repos (the repository link):
--   issues_intake: 1 when the issues of the linked repository become Requests;
--   trusted_authors: JSON list of GitHub logins (lower case) whose issues need
--     no approval; NULL means the default, the owner of the linked repository;
--   issues_auto: 1 when a Request of a trusted author goes through shaping,
--     plan approval, acceptance and the Queue without a person.
-- work_requests (the issue a Request came from, and its approval):
--   issue_repo, issue_number, issue_url, issue_author: the source issue, all
--     NULL for a Request that is not an issue; issue_repo is the canonical
--     'owner/name' in lower case; one issue is at most one Request;
--   approval: none (no approval needed), pending (an external author's issue
--     waits for a person), approved, rejected;
--   auto: 1 when the Request runs without a person (trusted author, setting on).
ALTER TABLE work_repos ADD COLUMN issues_intake INTEGER NOT NULL DEFAULT 0
  CHECK (issues_intake IN (0,1));
ALTER TABLE work_repos ADD COLUMN trusted_authors TEXT;
ALTER TABLE work_repos ADD COLUMN issues_auto INTEGER NOT NULL DEFAULT 0
  CHECK (issues_auto IN (0,1));
ALTER TABLE work_requests ADD COLUMN issue_repo TEXT;
ALTER TABLE work_requests ADD COLUMN issue_number INTEGER;
ALTER TABLE work_requests ADD COLUMN issue_url TEXT;
ALTER TABLE work_requests ADD COLUMN issue_author TEXT;
ALTER TABLE work_requests ADD COLUMN approval TEXT NOT NULL DEFAULT 'none'
  CHECK (approval IN ('none','pending','approved','rejected'));
ALTER TABLE work_requests ADD COLUMN auto INTEGER NOT NULL DEFAULT 0
  CHECK (auto IN (0,1));
CREATE UNIQUE INDEX work_requests_issue ON work_requests(issue_repo, issue_number)
  WHERE issue_repo IS NOT NULL;
