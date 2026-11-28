/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board's stars while the network process has not answered
// yet: a star shows at once; a second click before the first answer takes
// it back (never asks the same star twice); only the last answer is the
// favorites shown, an earlier one never shows over a later click.

import { expect, test } from "bun:test";
import type { Res } from "../src/protocol.ts";
import { boardsRig, withStarter } from "./boards-support.ts";
import { settle } from "./support.ts";

test("two clicks on a star before any answer: on, then off", async () => {
  const [r] = boardsRig();
  const host = withStarter(r);
  const answers: ((v: Res<string[]>) => void)[] = [];
  host.star = (project: string, on: boolean) => {
    host.stars.push([project, on]);
    return new Promise((done) => answers.push(done));
  };
  r.click("all-projects");
  r.click("star-P");
  // Shown at once.
  expect(r.find("star-P")?.textContent).toBe("★");
  r.click("star-P");
  expect(host.stars).toEqual([
    ["P", true],
    ["P", false],
  ]);
  expect(r.find("star-P")?.textContent).toBe("☆");
  // The first answer (P starred) comes while the second is on its way: not shown.
  answers[0]?.({ ok: true, value: ["P"] });
  await settle();
  expect(r.find("star-P")?.textContent).toBe("☆");
  // The last answer is what the file has.
  answers[1]?.({ ok: true, value: [] });
  await settle();
  expect(r.find("star-P")?.textContent).toBe("☆");
  expect(r.desk.boards.favorites.size).toBe(0);
});
