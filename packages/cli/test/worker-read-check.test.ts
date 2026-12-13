/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a connection check reads from the agent's model list: the full name
// an offered alias stands for, when the agent writes it.

import { expect, test } from "bun:test";
import { readCheck } from "../src/worker-chat.ts";

const session = (options: unknown[]) => ({
  configOptions: [{ category: "model", options }],
});

test("an alias's full name is read from its description or name", () => {
  const r = readCheck(
    {},
    session([
      { value: "opus", name: "Opus", description: "Currently claude-opus-4-1, for hard tasks" },
      { value: "sonnet", name: "claude-sonnet-4-5 (default)" },
      { value: "haiku", name: "Haiku", description: "Fast" },
      { value: "claude-opus-5-5", name: "Opus 5.5", description: "Newest" },
    ]),
  );
  expect(r.models).toEqual([
    { id: "opus", name: "Opus", full: "claude-opus-4-1" },
    { id: "sonnet", name: "claude-sonnet-4-5 (default)", full: "claude-sonnet-4-5" },
    { id: "haiku", name: "Haiku" },
    { id: "claude-opus-5-5", name: "Opus 5.5" },
  ]);
});
