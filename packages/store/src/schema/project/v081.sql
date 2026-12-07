/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The external review (ocr) record of a review Run's end, as JSON; NULL for
-- a Run that has none (every Run from before, every build).
ALTER TABLE work_runs ADD COLUMN ocr TEXT;
