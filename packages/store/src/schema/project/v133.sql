/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- A batch of the merge train: Queue entries that land together on one base. batch_id is the id of
-- the lead entry of the batch (NULL for a single entry), batch_pos the 0-based position in the
-- batch; the landing order is the order of batch_pos. This migration has no Rust counterpart, like
-- the pr_green migrations: the Rust server makes no batches on this data.
-- The unique index work_queue_base (v062) let one entry in checking, landing or unknown stand on
-- a url and branch. It now holds that only for entries outside a batch, so a batch may hold
-- several entries on one base while a single entry still cannot. A batch member that goes back to
-- waiting loses both columns; done and retired entries keep them.
ALTER TABLE work_queue ADD COLUMN batch_id INTEGER;
ALTER TABLE work_queue ADD COLUMN batch_pos INTEGER;
DROP INDEX work_queue_base;
CREATE UNIQUE INDEX work_queue_base ON work_queue(url,branch)
  WHERE phase IN ('checking','landing','unknown') AND batch_id IS NULL;
CREATE UNIQUE INDEX work_queue_batch_pos ON work_queue(batch_id,batch_pos)
  WHERE batch_id IS NOT NULL;
