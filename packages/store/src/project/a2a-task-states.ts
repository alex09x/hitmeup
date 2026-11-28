/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A task states (hitmeup-store project/a2a_task_states.rs). For now the
// marker of a task-state update; the rest comes with A2A.

/** The selectors of a message that only records an A2A task's state: not a reply of its thread. */
export const A2A_SELECTORS = '{"chat":"a2a"}';
