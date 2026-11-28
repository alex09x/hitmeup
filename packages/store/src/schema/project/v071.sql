/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
CREATE INDEX work_requests_thread_history ON work_requests(thread_id,created_seq);
CREATE INDEX work_tickets_thread_history ON work_tickets(thread_id,request_id,created_seq);
