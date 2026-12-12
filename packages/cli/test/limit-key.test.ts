/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { limitKey } from "../src/limit-key.ts";

const agent = (name: string, family: string, program: string) => ({
  name,
  family,
  command: { program, args: [] },
});

test("a plain claude or codex agent keeps its key", () => {
  expect(limitKey(agent("claude", "claude", "claude"))).toEqual({
    key: "claude",
    parser: "claude",
  });
  expect(limitKey(agent("codex", "openai", "codex-acp"))).toEqual({
    key: "codex",
    parser: "codex",
  });
});

test("a claude-family agent behind a custom wrapper and name gets the claude key", () => {
  expect(limitKey(agent("work-claude", "Claude", "/opt/bin/wrap"))).toEqual({
    key: "claude",
    parser: "claude",
  });
});

test("an agent with the api_key setting has its own key and no parser, whatever its program", () => {
  const api = { keychain: "hitmeup-x", budget_usd: 200 };
  expect(limitKey({ ...agent("api-a", "anthropic", "claude-agent-acp"), api_key: api })).toEqual({
    key: "api-a",
    parser: undefined,
  });
  expect(limitKey({ ...agent("api-c", "codex", "codex-acp"), api_key: api })).toEqual({
    key: "api-c",
    parser: undefined,
  });
});

test("another family keeps its name and has no parser", () => {
  expect(limitKey(agent("gem", "google", "gemini"))).toEqual({ key: "gem", parser: undefined });
});
