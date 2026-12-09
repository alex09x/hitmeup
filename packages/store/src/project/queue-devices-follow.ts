/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Queue devices follow the repository binding: every save of the binding
// gives the devices of that repository its url and base, and (for devices
// that reported or were granted a policy) an entry for the team's current
// profile. Earlier entries stay for the work accepted under them; revoked
// devices are not touched.

import type { Database } from "bun:sqlite";

/** Refresh the live Queue devices of repository `name` to binding `url`/`base`. */
export function followBinding(c: Database, name: string, url: string, base: string): void {
  // Keys sorted, as grant() writes this JSON. An entry with the same profile
  // and rev but another url does not count: allows() matches all of them.
  c.query(
    `UPDATE work_queue_devices AS d
        SET allowed=json_insert(d.allowed,'$[#]',json_object(
              'base',?3,'profile',p.name,'repo',?1,'rev',p.rev,'sha256',p.sha256,'url',?2))
       FROM worker_team_grants g
       JOIN worker_teams t ON t.id=g.team_id
       JOIN work_profiles p ON p.name=t.profile AND p.rev=t.profile_rev
      WHERE g.device_id=d.device_id AND g.role='queue' AND g.retired_at IS NULL
        AND d.allowed IS NOT NULL AND d.revoked_at IS NULL
        AND d.repo=?1 COLLATE NOCASE
        AND NOT EXISTS(SELECT 1 FROM json_each(d.allowed) j
              WHERE j.value->>'url'=?2 AND j.value->>'base'=?3
                AND j.value->>'profile'=p.name AND j.value->>'rev'=p.rev)`,
  ).run(name, url, base);
  c.query(
    `UPDATE work_queue_devices SET url=?2, branch=?3
      WHERE repo=?1 COLLATE NOCASE AND revoked_at IS NULL AND (url<>?2 OR branch<>?3)`,
  ).run(name, url, base);
}
