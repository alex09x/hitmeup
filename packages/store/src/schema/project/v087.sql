/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- The words of the asking project that came in answer to the questions of the
-- planner of an ask Request (kept until the planner has shaped it again).
ALTER TABLE work_shapes ADD COLUMN reply TEXT;
