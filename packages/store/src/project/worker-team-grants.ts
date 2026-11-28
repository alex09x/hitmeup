/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A worker team's managed devices (hitmeup-store
// project/worker_team/grants.rs): one device per machine and role, its
// Runner or Queue enrollment, its retirement through the normal Run fences,
// and who owns a managed device.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { deviceLive } from "./agent-sessions.ts";
import { currentOwner, endSessions } from "./agents.ts";
import type { ProjectDb } from "./index.ts";
import { retireDeviceTx } from "./work-run-retire.ts";
import type { Profile, Repo } from "./work-setup.ts";
import { authorizeOwner, invalid } from "./worker-team-setup.ts";
import {
  newId,
  parseRole,
  type WorkerGrant,
  type WorkerRecipe,
  type WorkerTeamInput,
} from "./worker-team-types.ts";

/**
 * A managed device's owner. It is set even when `current_grant` is null:
 * authentication must reject that case rather than falling back to ordinary
 * native-device auth.
 */
export interface WorkerDeviceOwner {
  worker_id: string;
  owner_account_id: string;
  team_id: string;
  current_grant: WorkerGrant | null;
  retired_at: number | null;
}

const exists = (c: Database, sql: string, ...args: (string | number | Uint8Array)[]) =>
  (c.query(sql).get(...args) as { x: number } | null)?.x === 1;

/** The device of recipe `r`'s role on machine `i.worker_id`: the one it has, or a new one. */
export function grant(
  c: Database,
  team: string,
  i: WorkerTeamInput,
  r: WorkerRecipe,
  agent: string,
  repo: Repo,
  profile: Profile,
  now: number,
): WorkerGrant {
  const previous = c
    .query<{ device_id: string }, [string, string, string]>(
      `SELECT device_id FROM worker_team_grants
        WHERE team_id=?1 AND worker_id=?2 AND role=?3 AND retired_at IS NULL`,
    )
    .get(team, i.worker_id, r.role)?.device_id;
  let device: string;
  if (previous !== undefined) {
    const revoked = () => new StoreError({ kind: "device_revoked" });
    if (!deviceLive(c, agent, previous)) throw revoked();
    if (
      !exists(
        c,
        "SELECT EXISTS(SELECT 1 FROM agent_devices WHERE id=?1 AND public_key=?2) AS x",
        previous,
        i.public_key,
      )
    ) {
      throw revoked();
    }
    // Never silently resurrect a revoked enrollment or change its authority.
    let allowed = true;
    if (r.role === "queue") {
      allowed = exists(
        c,
        "SELECT EXISTS(SELECT 1 FROM work_queue_devices WHERE device_id=?1 AND revoked_at IS NULL AND repo=?2 AND url=?3 AND branch=?4) AS x",
        previous,
        repo.name,
        repo.url,
        repo.base,
      );
    } else if (r.role !== "chat-host") {
      allowed = exists(
        c,
        "SELECT EXISTS(SELECT 1 FROM work_runners WHERE device_id=?1 AND revoked_at IS NULL AND family=?2) AS x",
        previous,
        r.family,
      );
    }
    if (!allowed) throw revoked();
    device = previous;
  } else {
    device = newId();
    const owner = currentOwner(c, agent);
    if (owner === null) throw new StoreError({ kind: "forbidden" });
    const fingerprint = new Bun.CryptoHasher("sha256").update(i.public_key).digest("hex");
    c.query(
      "INSERT INTO agent_devices(id,agent_id,epoch,name,public_key,fingerprint,store,created_at) VALUES (?1,?2,?3,?4,?5,?6,'file',?7)",
    ).run(device, agent, owner.epoch, i.worker_id, i.public_key, fingerprint, now);
    c.query(
      "INSERT INTO worker_team_grants(device_id,team_id,worker_id,role,agent_id,granted_at) VALUES (?1,?2,?3,?4,?5,?6)",
    ).run(device, team, i.worker_id, r.role, agent, now);
    if (r.role === "queue") {
      // Keys sorted, as the Rust server writes this JSON.
      const allowed = JSON.stringify([
        {
          base: repo.base,
          profile: profile.name,
          repo: repo.name,
          rev: profile.rev,
          sha256: profile.sha256,
          url: repo.url,
        },
      ]);
      c.query(
        "INSERT INTO work_queue_devices(device_id,agent_id,repo,url,branch,allowed) VALUES (?1,?2,?3,?4,?5,?6)",
      ).run(device, agent, repo.name, repo.url, repo.base, allowed);
    } else if (r.role !== "chat-host") {
      c.query(
        "INSERT INTO work_runners(agent_id,device_id,allowed_by,allowed_at,family) VALUES (?1,?2,?3,?4,?5)",
      ).run(agent, device, i.actor, now, r.family);
    }
  }
  return { role: r.role, agent_id: agent, device_id: device, label: r.label, family: r.family };
}

/** Retire managed device `device` of `agent`: its grant, enrollments, sessions and Runs end. */
export function retire(
  db: ProjectDb,
  tx: Database,
  agent: string,
  device: string,
  actor: string,
  now: number,
): void {
  tx.query(
    "UPDATE worker_team_grants SET retired_at=COALESCE(retired_at,?2) WHERE device_id=?1",
  ).run(device, now);
  tx.query("UPDATE agent_devices SET revoked_at=COALESCE(revoked_at,?2) WHERE id=?1").run(
    device,
    now,
  );
  tx.query("UPDATE work_runners SET revoked_at=COALESCE(revoked_at,?2) WHERE device_id=?1").run(
    device,
    now,
  );
  tx.query(
    "UPDATE work_queue_devices SET revoked_at=COALESCE(revoked_at,?2) WHERE device_id=?1",
  ).run(device, now);
  endSessions(tx, agent, device, now);
  retireDeviceTx(db, tx, agent, device, actor, [], 0, now);
}

/** Retire an invalid managed credential through the normal Run fences. */
export function retireManagedDevice(db: ProjectDb, device: string, now: number): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const agent = tx
        .query<{ agent_id: string }, [string]>(
          "SELECT d.agent_id AS agent_id FROM agent_devices d JOIN worker_team_grants g ON g.device_id=d.id WHERE d.id=?1",
        )
        .get(device)?.agent_id;
      if (agent !== undefined) retire(db, tx, agent, device, agent, now);
    }),
  );
}

interface DeviceRecord {
  worker_id: string;
  owner_account_id: string;
  team_id: string;
  role: string;
  agent_id: string;
  label: string;
  family: string;
  retired_at: number | null;
  revoked_at: number | null;
}

/**
 * Native devices are null; retired or invalid managed devices have no
 * current grant. This distinction persists across project reopen.
 */
export function workerDeviceOwner(db: ProjectDb, device: string): WorkerDeviceOwner | null {
  return read(db, (c) => {
    const row = c
      .query<DeviceRecord, [string]>(
        `SELECT g.worker_id AS worker_id,w.owner_account_id AS owner_account_id,g.team_id AS team_id,g.role AS role,
                g.agent_id AS agent_id,r.label AS label,r.family AS family,g.retired_at AS retired_at,w.revoked_at AS revoked_at
                FROM worker_team_grants g JOIN worker_team_workers w ON w.worker_id=g.worker_id
                JOIN worker_team_roles r ON r.team_id=g.team_id AND r.role=g.role WHERE g.device_id=?1`,
      )
      .get(device);
    if (row === null) return null;
    const role = parseRole(row.role);
    const live =
      row.retired_at === null && row.revoked_at === null && deviceLive(c, row.agent_id, device);
    let enrolled = true;
    if (role === "queue") {
      enrolled = exists(
        c,
        "SELECT EXISTS(SELECT 1 FROM work_queue_devices WHERE device_id=?1 AND revoked_at IS NULL) AS x",
        device,
      );
    } else if (role !== "chat-host") {
      enrolled = exists(
        c,
        "SELECT EXISTS(SELECT 1 FROM work_runners WHERE device_id=?1 AND revoked_at IS NULL) AS x",
        device,
      );
    }
    const current: WorkerGrant | null =
      live && enrolled
        ? { role, agent_id: row.agent_id, device_id: device, label: row.label, family: row.family }
        : null;
    return {
      worker_id: row.worker_id,
      owner_account_id: row.owner_account_id,
      team_id: row.team_id,
      retired_at: row.retired_at,
      current_grant: current,
    };
  });
}

/**
 * Terminal machine disable: retire all its managed grants in this project,
 * ending sessions and Runs via the normal device retirement path.
 */
export function revokeWorkerTeam(
  db: ProjectDb,
  worker: string,
  owner: string,
  actor: string,
  now: number,
): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      authorizeOwner(tx, owner, actor);
      const same = exists(
        tx,
        "SELECT EXISTS(SELECT 1 FROM worker_team_workers WHERE worker_id=?1 AND owner_account_id=?2) AS x",
        worker,
        owner,
      );
      if (!same) throw invalid("No machine owned by this account.");
      tx.query(
        "UPDATE worker_team_workers SET revoked_at=COALESCE(revoked_at,?2) WHERE worker_id=?1",
      ).run(worker, now);
      const devices = tx
        .query<{ agent_id: string; device_id: string }, [string]>(
          "SELECT agent_id,device_id FROM worker_team_grants WHERE worker_id=?1 AND retired_at IS NULL",
        )
        .all(worker);
      for (const { agent_id: a, device_id: d } of devices) retire(db, tx, a, d, actor, now);
    }),
  );
}
