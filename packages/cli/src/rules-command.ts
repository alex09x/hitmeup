/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shape of the `rules_command` setting, shared by the routing file, the
// role file and the Queue policy.

import { z } from "zod";

export const RulesCommand = z
  .array(z.string())
  .min(1)
  .refine((argv) => argv[0] !== "", "program must not be empty");

export type RulesCommandValue = z.infer<typeof RulesCommand>;
