/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
ALTER TABLE work_tickets ADD COLUMN comment_text_rev INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER work_comment_text_changed AFTER UPDATE OF text ON work_tickets WHEN NEW.text<>OLD.text
BEGIN UPDATE work_tickets SET comment_text_rev=OLD.comment_text_rev+1 WHERE id=NEW.id; END;
CREATE TABLE work_comment_threads (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, item_id TEXT NOT NULL,
 original TEXT NOT NULL, anchor TEXT, binding TEXT,
 settled INTEGER NOT NULL DEFAULT 0, disposition TEXT, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX work_comment_threads_item ON work_comment_threads(item_id,created_at,id);
CREATE TABLE work_comment_messages (
 seq INTEGER PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES work_comment_threads(id),
 kind TEXT NOT NULL, body TEXT NOT NULL, actor_id TEXT NOT NULL, disposition TEXT, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX work_comment_messages_thread ON work_comment_messages(thread_id,seq);
CREATE TABLE work_comment_returns (
 id TEXT PRIMARY KEY, item_id TEXT NOT NULL, handoff TEXT NOT NULL, pending INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX work_comment_open_return ON work_comment_returns(item_id) WHERE pending=1;
CREATE TABLE work_comment_runs (
 run_id TEXT PRIMARY KEY, return_id TEXT NOT NULL REFERENCES work_comment_returns(id)
) STRICT;
CREATE TABLE work_comment_receipts (
 actor TEXT NOT NULL, item_id TEXT NOT NULL, key TEXT NOT NULL, operation TEXT NOT NULL,
 digest BLOB NOT NULL, response TEXT NOT NULL, PRIMARY KEY(actor,item_id,key)
) STRICT;
