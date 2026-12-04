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
import { driverOf } from "../src/runner-driver.ts";

const stream = ["claude", "-p", "--output-format", "stream-json", "--verbose"];

test("a Claude stream-json command is read as a stream under an acp recipe", () => {
  expect(driverOf("acp", stream)).toBe("claude_stream");
});

test("a command that speaks ACP keeps the ACP driver", () => {
  expect(driverOf("acp", ["claude-agent-acp"])).toBe("acp");
  expect(driverOf("acp", ["/opt/bin/codex-acp"])).toBe("acp");
});

test("a plain recipe reads the command as before", () => {
  expect(driverOf(undefined, stream)).toBe("claude_stream");
  expect(driverOf("none", ["echo", "hi"])).toBe("none");
});
