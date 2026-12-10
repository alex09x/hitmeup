/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Worker teams (hitmeup-store tests/worker_team.rs and
// worker_team_profile.rs): stable seats and devices, credentials that never
// come back, explicit adoption and override, and the profile a machine trusts.

import { expect, test } from "bun:test";
import { agentOwner, capabilities, wakeFrom } from "../src/project/agents.ts";
import { agentDevice, revokeAgentDevice } from "../src/project/enroll.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { insertPrincipal, principal } from "../src/project/principals.ts";
import { queueEnroll } from "../src/project/queue-intake.ts";
import {
  workAllowRunner,
  workRepo,
  workSetProfile,
  workSetRepo,
} from "../src/project/work-setup.ts";
import {
  provisionWorkerTeam,
  revokeWorkerTeam,
  type WorkerRecipe,
  workerDeviceOwner,
} from "../src/project/worker-team.ts";
import { thrown } from "./support.ts";
import {
  agent,
  count,
  human,
  input,
  recipes,
  session,
  sql,
  teamDb,
} from "./worker-team-support.ts";

const AUTHOR = { name: "Test Owner", email: "owner@example.org" };
const kind = (f: () => unknown) => thrown(f).detail.kind;

/** Recipe `n` of `rs` (there are five). */
function recipe(rs: readonly WorkerRecipe[], n: number): WorkerRecipe {
  const r = rs[n];
  if (r === undefined) throw new Error(`no recipe ${n}`);
  return r;
}

test("provisions stable seats, separate authority, and reopens", () => {
  const db = teamDb();
  const rs = recipes();
  const first = provisionWorkerTeam(db, input(rs), 10);
  const second = provisionWorkerTeam(db, input(rs), 20);
  expect(second.id).toBe(first.id);
  expect(second.group_id).toBe(first.group_id);
  expect(second.grants).toEqual(first.grants);
  expect(first.profile.rev).toBe(1);
  expect(count(db, "work_profiles")).toBe(1);
  expect(count(db, "agent_devices")).toBe(5);
  expect(count(db, "work_runners")).toBe(3);
  expect(count(db, "work_queue_devices")).toBe(1);
  expect(count(db, "group_members")).toBe(6);
  for (const g of first.grants) {
    expect([...(agentDevice(db, g.device_id)?.public_key ?? [])]).toEqual(new Array(32).fill(7));
    const managed = workerDeviceOwner(db, g.device_id);
    expect(managed?.worker_id).toBe("machine-1");
    expect(managed?.owner_account_id).toBe("account");
    expect(managed?.current_grant).toEqual(g);
    expect(capabilities(db, g.agent_id)).toContain("post");
    expect(wakeFrom(db, g.agent_id)).toContain("#dev");
  }
  const queue = first.grants[3];
  const builder = first.grants[1];
  if (queue === undefined || builder === undefined) throw new Error("five grants");
  expect(() => workAllowRunner(db, queue.agent_id, queue.device_id, null, "owner", 30)).toThrow();
  expect(() => queueEnroll(db, builder.agent_id, builder.device_id, "app", "owner")).toThrow();
  closeProject(db);
  const again = openProject(db.path);
  expect(provisionWorkerTeam(again, input(rs), 40).grants).toEqual(first.grants);
});

test("credentials and revoked devices never resurrect", () => {
  const db = teamDb();
  const rs = recipes();
  const team = provisionWorkerTeam(db, input(rs), 10);
  const conflicting = { ...input(rs), public_key: new Uint8Array(32).fill(8) };
  expect(kind(() => provisionWorkerTeam(db, conflicting, 20))).toBe("device_revoked");
  const g = team.grants[1];
  if (g === undefined) throw new Error("five grants");
  revokeAgentDevice(db, g.agent_id, g.device_id, "owner", 30);
  expect(workerDeviceOwner(db, g.device_id)?.current_grant).toBeNull();
  expect(kind(() => provisionWorkerTeam(db, input(rs), 40))).toBe("device_revoked");
  expect(count(db, "agent_devices")).toBe(5);
});

test("explicit adoption preserves native devices and profile state", () => {
  const db = teamDb();
  const a = agent(db, "existing", "account");
  sql(db, (c) =>
    c
      .query(
        "INSERT INTO agent_devices(id,agent_id,epoch,name,public_key,fingerprint,store,created_at) VALUES ('native',?1,1,'native',?2,'original','keychain',1)",
      )
      .run(a, new Uint8Array(32).fill(9)),
  );
  session(db, a, "native", "native-session", 1);
  const rs = recipes();
  rs[1] = { ...recipe(rs, 1), adopt: { id: a } };
  const team = provisionWorkerTeam(db, input(rs), 10);
  expect(team.grants[1]?.agent_id).toBe(a);
  expect(principal(db, a)?.about).toBe("original");
  expect(principal(db, a)?.roles).toContain("original-role");
  expect(workerDeviceOwner(db, "native")).toBeNull();
  const native = agentDevice(db, "native");
  revokeWorkerTeam(db, "machine-1", "account", "owner", 20);
  expect(agentDevice(db, "native")).toEqual(native);
  const ended = sql(db, (c) =>
    c
      .query<{ e: number | null }, []>(
        "SELECT ended_at AS e FROM sessions WHERE id='native-session'",
      )
      .get(),
  );
  expect(ended?.e).toBeNull();
  for (const g of team.grants) expect(workerDeviceOwner(db, g.device_id)?.current_grant).toBeNull();
  expect(() => provisionWorkerTeam(db, input(rs), 30)).toThrow();
});

test("no name takeover, and a failed last role rolls back everything", () => {
  const db = teamDb();
  const a = agent(db, "chat-host", "account");
  const rs = recipes();
  expect(kind(() => provisionWorkerTeam(db, input(rs), 10))).toBe("name_taken");
  for (const table of ["worker_teams", "worker_team_workers", "work_repos", "agent_devices"]) {
    expect(count(db, table)).toBe(0);
  }
  expect(principal(db, a)).not.toBeNull();
  rs[4] = { ...recipe(rs, 4), adopt: { name: "chat-host" } };
  expect(provisionWorkerTeam(db, input(rs), 20).grants[4]?.agent_id).toBe(a);
});

test("rejects a foreign owner, a member actor and inexact adoption", () => {
  const db = teamDb();
  const a = agent(db, "Existing", "foreign");
  const rs = recipes();
  const builder = recipe(rs, 1);
  rs[1] = { ...builder, adopt: { id: a } };
  expect(kind(() => provisionWorkerTeam(db, input(rs), 10))).toBe("forbidden");
  rs[1] = { ...builder, adopt: { name: "existing" } };
  expect(() => provisionWorkerTeam(db, input(rs), 10)).toThrow();
  rs[1] = { ...builder, adopt: null };
  insertPrincipal(db, human("member", "member-account", "member"));
  expect(kind(() => provisionWorkerTeam(db, { ...input(rs), actor: "member" }, 10))).toBe(
    "forbidden",
  );
  expect(
    kind(() => provisionWorkerTeam(db, { ...input(rs), owner_account: "member-account" }, 10)),
  ).toBe("forbidden");
  expect(count(db, "worker_teams")).toBe(0);
});

test("an explicit override retires managed sessions and keeps the other roles", () => {
  const db = teamDb();
  const rs = recipes();
  const team = provisionWorkerTeam(db, input(rs), 10);
  const builder = team.grants[1];
  if (builder === undefined) throw new Error("five grants");
  session(db, builder.agent_id, builder.device_id, "old", 2);
  const replacement = agent(db, "replacement", "account");
  rs[1] = { ...recipe(rs, 1), adopt: { id: replacement } };
  expect(() => provisionWorkerTeam(db, input(rs), 20)).toThrow();
  expect(workerDeviceOwner(db, builder.device_id)?.current_grant).not.toBeNull();
  rs[1] = { ...recipe(rs, 1), override_role: true };
  const newer = provisionWorkerTeam(db, input(rs), 30);
  expect(newer.grants[1]?.agent_id).toBe(replacement);
  expect(newer.grants[1]?.device_id).not.toBe(builder.device_id);
  for (const n of [0, 2, 3, 4]) expect(newer.grants[n] ?? null).toEqual(team.grants[n] ?? null);
  const retired = workerDeviceOwner(db, builder.device_id);
  expect(retired?.retired_at).toBe(30);
  expect(retired?.current_grant).toBeNull();
  expect(
    sql(
      db,
      (c) =>
        c.query<{ e: number }, []>("SELECT ended_at AS e FROM sessions WHERE id='old'").get()?.e,
    ),
  ).toBe(30);
  expect(provisionWorkerTeam(db, input(rs), 40).grants).toEqual(newer.grants);
});

test("a second machine shares role seats but has distinct devices", () => {
  const db = teamDb();
  const rs = recipes();
  const first = provisionWorkerTeam(db, input(rs), 10);
  const second = provisionWorkerTeam(
    db,
    { ...input(rs), worker_id: "machine-2", public_key: new Uint8Array(32).fill(8) },
    20,
  );
  expect(second.id).toBe(first.id);
  first.grants.forEach((a, i) => {
    expect(second.grants[i]?.agent_id).toBe(a.agent_id);
    expect(second.grants[i]?.device_id).not.toBe(a.device_id);
  });
  revokeWorkerTeam(db, "machine-1", "account", "owner", 30);
  for (const g of second.grants)
    expect(workerDeviceOwner(db, g.device_id)?.current_grant).not.toBeNull();
});

test("a pinned profile and binding are reused without revision changes", () => {
  const db = teamDb();
  const rs = recipes();
  workSetRepo(db, "app", "https://example.org/app.git", "main", AUTHOR, "owner", 1);
  const old = workSetProfile(db, "approved", "app", "[]", 60, "owner", 2);
  workSetProfile(db, "approved", "app", "[]", 90, "owner", 3);
  const team = provisionWorkerTeam(db, { ...input(rs), profile_rev: old.rev }, 10);
  expect(team.profile.rev).toBe(old.rev);
  expect(team.profile.sha256).toBe(old.sha256);
  expect(count(db, "work_profiles")).toBe(2);
  expect(() => provisionWorkerTeam(db, { ...input(rs), base: "other" }, 20)).toThrow();
  expect(() => provisionWorkerTeam(db, { ...input(rs), checks: '[["other"]]' }, 20)).toThrow();
  expect(workRepo(db, "app")?.base).toBe("main");
  expect(count(db, "work_profiles")).toBe(2);
});

test("rejects builtin, archived and shared groups", () => {
  const db = teamDb();
  const rs = recipes();
  const first = provisionWorkerTeam(db, input(rs), 10);
  const exec = (q: string) => sql(db, (c) => c.query(q).run(first.group_id));
  exec("UPDATE groups SET archived_at=11 WHERE id=?1");
  expect(() => provisionWorkerTeam(db, input(rs), 20)).toThrow();
  exec("UPDATE groups SET archived_at=NULL WHERE id=?1");
  exec("INSERT INTO shared_groups(group_id,shared_at) VALUES (?1,11)");
  expect(() => provisionWorkerTeam(db, input(rs), 20)).toThrow();
  exec("DELETE FROM shared_groups WHERE group_id=?1");
  // The built-in group cannot become a private team group regardless of its name.
  sql(db, (c) =>
    c.run(
      "INSERT INTO groups(id,name,history,pins,created_by,created_at) VALUES ('P','builtin','all','admins','owner',1)",
    ),
  );
  expect(() => provisionWorkerTeam(db, { ...input(rs), group_name: "builtin" }, 20)).toThrow();
});

test("the team migration preserves existing project rows", () => {
  const db = teamDb();
  const a = agent(db, "native-agent", "account");
  closeProject(db);
  sql(db, (c) =>
    c.run(`DROP TABLE work_ticket_landing;
        ALTER TABLE work_queue DROP COLUMN gh_state; ALTER TABLE work_queue DROP COLUMN pr_number;
        ALTER TABLE work_queue DROP COLUMN pr_url; ALTER TABLE work_queue DROP COLUMN gh_branch;
        ALTER TABLE work_queue DROP COLUMN gh_branch_url; ALTER TABLE work_queue DROP COLUMN gh_why;
        ALTER TABLE work_queue DROP COLUMN folder_note;
        ALTER TABLE work_queue DROP COLUMN landing;
        DROP INDEX work_requests_issue;
        ALTER TABLE work_requests DROP COLUMN issue_repo; ALTER TABLE work_requests DROP COLUMN issue_number;
        ALTER TABLE work_requests DROP COLUMN issue_url; ALTER TABLE work_requests DROP COLUMN issue_author;
        ALTER TABLE work_requests DROP COLUMN approval; ALTER TABLE work_requests DROP COLUMN auto;
        ALTER TABLE work_repos DROP COLUMN issues_intake; ALTER TABLE work_repos DROP COLUMN trusted_authors;
        ALTER TABLE work_repos DROP COLUMN issues_auto;
        ALTER TABLE work_repos DROP COLUMN github; ALTER TABLE work_repos DROP COLUMN folder;
        ALTER TABLE work_repos DROP COLUMN landing;
        ALTER TABLE work_runs DROP COLUMN ocr;
        DROP TABLE work_shape_run_usage; DROP TABLE work_run_usage;
        DROP TABLE work_shape_run_activity_sources; DROP TABLE work_shape_run_activity;
        DROP TABLE work_run_activity_sources; DROP TABLE work_run_activity;
        DROP TABLE work_run_routes; DROP TABLE work_git_authors;
        ALTER TABLE work_repos DROP COLUMN author_name; ALTER TABLE work_repos DROP COLUMN author_email;
        ALTER TABLE work_runners ADD COLUMN mode TEXT DEFAULT 'plain';
        DROP TRIGGER worker_team_seat_independent; DROP TRIGGER worker_team_seat_deleted;
        DROP TRIGGER worker_team_role_deleted;
        DROP TABLE worker_team_functional_roles; DROP TABLE worker_team_seats;
        DROP TABLE worker_team_grants; DROP TABLE worker_team_roles;
        DROP TABLE worker_teams; DROP TABLE worker_team_workers;
        DROP TABLE link_revoke_outbox;
        DROP TABLE project_rules_revisions; DROP TABLE project_rules;
        DROP TABLE work_ask_chains; DROP TABLE work_ask_jobs; DROP TABLE work_ask_outbox; DROP TABLE work_ask_messages;
        DROP TABLE work_ask_origins; DROP TABLE work_asks;
        ALTER TABLE work_shapes DROP COLUMN reply;
        DROP TABLE settings;
        ALTER TABLE work_queue DROP COLUMN group_branch;
        DROP TABLE request_group_fixes; DROP TABLE request_group_items; DROP TABLE request_groups;
        DROP TABLE intake_batch_items; DROP TABLE intake_batches;
        ALTER TABLE work_tickets DROP COLUMN escalated;
        DROP TABLE ci_base; ALTER TABLE work_requests DROP COLUMN priority;
        UPDATE meta SET value='71' WHERE key='schema_version';`),
  );
  const again = openProject(db.path);
  expect(principal(again, a)?.about).toBe("original");
  expect(agentOwner(again, a)?.owner_account_id).toBe("account");
  expect(count(again, "worker_team_grants")).toBe(0);
  expect(() => provisionWorkerTeam(again, input(recipes()), 10)).not.toThrow();
  expect(principal(again, a)?.roles).toEqual(["original-role"]);
});

test("a differing profile revision is refused with its name and ways forward", () => {
  const db = teamDb();
  workSetRepo(db, "app", "https://example.org/app.git", "main", AUTHOR, "owner", 1);
  // The team input brings a 60 second limit; the stored revision has 90.
  const stored = workSetProfile(db, "approved", "app", "[]", 90, "owner", 2);
  const e = thrown(() => provisionWorkerTeam(db, input(recipes()), 10));
  if (e.detail.kind !== "work_rule")
    throw new Error(`expected a work rule error, got ${e.detail.kind}`);
  const why = e.detail.message;
  for (const part of [
    "Profile approved",
    `revision ${stored.rev}`,
    "template that this machine trusts",
    "Set the profile again",
    "newest revision equals that template",
    "--rebind-template",
  ]) {
    expect(why).toContain(part);
  }
  expect(why.includes("[]") || why.includes("90")).toBe(false);
  expect(count(db, "worker_teams")).toBe(0);
  expect(count(db, "work_profiles")).toBe(1);
  expect(
    sql(
      db,
      (c) =>
        c
          .query<{ r: number }, []>("SELECT max(rev) AS r FROM work_profiles WHERE name='approved'")
          .get()?.r,
    ),
  ).toBe(stored.rev);
});
