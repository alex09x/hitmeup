/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The profile a new Ticket takes when the create names none.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { workRequest } from "../src/project/work.ts";
import { defaultProfile, profileForNew } from "../src/project/work-default-profile.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, type Board, newBoard } from "./board-support.ts";

/** A board with repository `web` and the profiles `names`; alex holds the builder role. */
function stand(names: string[]): Board {
  const b = newBoard();
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web','u','main','A',1)",
    );
    for (const n of names) {
      c.run(
        "INSERT INTO work_profiles(name, rev, repo, checks, timeout_s, sha256, set_by, set_at) VALUES (?1,1,'web','[]',60,'x','A',1)",
        [n],
      );
    }
    c.run("INSERT INTO functional_roles(principal_id, role) VALUES ('A', 'builder')");
  });
  return b;
}

/** Request R1 in Building with one Ticket per name of `used` (a null name: no profile). */
function request(b: Board, used: (string | null)[]) {
  const r = b.building("r1", "R1");
  used.forEach((p, i) => {
    b.ticket(`T${i + 1}`, "r1");
    write(b.db, (c) => c.run("UPDATE work_tickets SET profile=?1 WHERE id=?2", [p, `T${i + 1}`]));
  });
  return r;
}

const hint = (b: Board) =>
  workerReadyHint(
    b.db,
    ALL,
    "web",
    { role: "builder", agent_id: "A", device_id: "d1", label: "b", family: "codex" } as WorkerGrant,
    1000,
  );

test("the Request's single existing profile is taken and the new Ticket is offered to the builder", () => {
  const b = stand(["ts", "other"]);
  request(b, ["ts", "ts", null]);
  const r = workRequest(b.db, "r1");
  if (r === null) throw new Error("no request");
  const p = profileForNew(b.db, "r1", null);
  expect(p).toBe("ts");
  // N1 is created with the chosen profile; then the older Tickets stop being
  // offered, so the hint can only be the new Ticket.
  const made = b.tryTicket("N1", r, [], p);
  write(b.db, (c) => c.run("UPDATE work_tickets SET profile=NULL WHERE id<>'N1'"));
  expect(made.state).toBe("ready");
  expect(made.profile).toBe("ts");
  expect(hint(b)).toBe("N1:1");
});

test("a Request with no other Tickets takes the project's only profile", () => {
  const b = stand(["ts"]);
  b.building("r1", "R1");
  expect(profileForNew(b.db, "r1", null)).toBe("ts");
});

test("a voted name that does not exist is not used: two profiles refuse", () => {
  const b = stand(["ts", "other"]);
  request(b, ["ts", "ghost"]);
  expect(defaultProfile(b.db, "r1")).toBeNull();
  expect(() => profileForNew(b.db, "r1", null)).toThrow(
    /pass --profile NAME \(existing: other, ts\)/,
  );
});

test("the same mix with exactly one project profile takes that one, not the voted name", () => {
  const b = stand(["only"]);
  request(b, ["only", "ghost"]);
  expect(profileForNew(b.db, "r1", null)).toBe("only");
  const c = stand(["ts"]);
  request(c, ["ghost", "ghost"]);
  expect(profileForNew(c.db, "r1", null)).toBe("ts");
});

test("two existing profiles in use with two project profiles are refused", () => {
  const b = stand(["a", "b"]);
  request(b, ["a", "b"]);
  expect(() => profileForNew(b.db, "r1", null)).toThrow(/No check profile could be chosen/);
});

test("a named profile is kept even when other Tickets use another", () => {
  const b = stand(["a", "b"]);
  request(b, ["a", "a"]);
  expect(profileForNew(b.db, "r1", "b")).toBe("b");
});
