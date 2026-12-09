/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Queue devices follow the repository binding on every save of it.

import { expect, test } from "bun:test";
import type { ProjectDb } from "../src/project/index.ts";
import { workSetRepo } from "../src/project/work-setup.ts";
import { provisionWorkerTeam } from "../src/project/worker-team.ts";
import { thrown } from "./support.ts";
import { input, recipes, sql, teamDb } from "./worker-team-support.ts";

const AUTHOR = { name: "Test Owner", email: "owner@example.org" };
const OLD = "https://example.org/app.git";
const NEW = "https://example.org/moved.git";

interface Device {
  url: string;
  branch: string;
  revoked_at: number | null;
  allowed: Record<string, unknown>[] | null;
}

function setup(): { db: ProjectDb; device: string } {
  const db = teamDb();
  const team = provisionWorkerTeam(db, input(recipes()), 10);
  const grant = team.grants.find((g) => g.role === "queue");
  if (grant === undefined) throw new Error("no queue grant");
  return { db, device: grant.device_id };
}

function row(db: ProjectDb, device: string): Device {
  const r = sql(db, (c) =>
    c
      .query<
        { url: string; branch: string; revoked_at: number | null; allowed: string | null },
        [string]
      >("SELECT url,branch,revoked_at,allowed FROM work_queue_devices WHERE device_id=?1")
      .get(device),
  );
  if (r === null) throw new Error("no device row");
  return { ...r, allowed: r.allowed === null ? null : JSON.parse(r.allowed) };
}

const save = (db: ProjectDb, url: string, base = "main") =>
  workSetRepo(db, "app", url, base, AUTHOR, "owner", 20);

const entry = (url: string, base = "main") => ({
  base,
  profile: "approved",
  repo: "app",
  rev: 1,
  sha256: expect.any(String),
  url,
});

test("a new url reaches the device's url, branch and allowed; old entries stay", () => {
  const { db, device } = setup();
  save(db, NEW);
  const d = row(db, device);
  expect([d.url, d.branch]).toEqual([NEW, "main"]);
  expect(d.allowed).toEqual([entry(OLD), entry(NEW)]);
  const sha = sql(
    db,
    (c) => c.query<{ sha256: string }, []>("SELECT sha256 FROM work_profiles").get()?.sha256 ?? "",
  );
  expect(d.allowed?.[1]?.sha256).toBe(sha);
  expect(Object.keys(d.allowed?.[1] ?? {})).toEqual([
    "base",
    "profile",
    "repo",
    "rev",
    "sha256",
    "url",
  ]);
});

test("a save with the same url and base repairs a stale device and adds no duplicate", () => {
  const { db, device } = setup();
  sql(db, (c) => c.query("UPDATE work_queue_devices SET url='https://old.example/x.git'").run());
  save(db, OLD);
  const fixed = row(db, device);
  expect([fixed.url, fixed.branch]).toEqual([OLD, "main"]);
  expect(fixed.allowed).toEqual([entry(OLD)]);
  save(db, OLD);
  save(db, OLD);
  expect(row(db, device).allowed).toEqual([entry(OLD)]);
});

test("a device that reported no policy gets url and branch only", () => {
  const { db, device } = setup();
  sql(db, (c) => c.query("UPDATE work_queue_devices SET allowed=NULL").run());
  save(db, NEW, "dev");
  expect(row(db, device)).toMatchObject({ url: NEW, branch: "dev", allowed: null });
});

test("a revoked device is not modified", () => {
  const { db, device } = setup();
  sql(db, (c) => c.query("UPDATE work_queue_devices SET revoked_at=15").run());
  const before = row(db, device);
  save(db, NEW);
  expect(row(db, device)).toEqual(before);
  expect(before.url).toBe(OLD);
});

test("the refusal while the Queue holds an entry stays, and leaves the device alone", () => {
  const { db, device } = setup();
  sql(db, (c) => {
    c.run("PRAGMA foreign_keys=OFF");
    c.query(
      `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,current_rev)
         VALUES ('T',1,'B','app',?1,'main','waiting',2)`,
    ).run(OLD);
  });
  const before = row(db, device);
  expect(thrown(() => save(db, NEW)).detail.kind).toBe("work_rule");
  expect(row(db, device)).toEqual(before);
  expect(sql(db, (c) => c.query("SELECT url FROM work_repos").get())).toEqual({ url: OLD });
});
