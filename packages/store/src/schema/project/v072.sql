/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- Retain retired grants so authentication never mistakes them for native devices.
CREATE TABLE worker_team_workers (
  worker_id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL,
  public_key BLOB NOT NULL CHECK(length(public_key)=32),
  revoked_at INTEGER
) STRICT;
CREATE TABLE worker_teams (
  id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL,
  group_id TEXT NOT NULL REFERENCES groups(id),
  repo TEXT NOT NULL COLLATE NOCASE REFERENCES work_repos(name),
  profile TEXT NOT NULL,
  profile_rev INTEGER NOT NULL,
  UNIQUE(owner_account_id,repo),
  FOREIGN KEY(profile,profile_rev) REFERENCES work_profiles(name,rev)
) STRICT;
CREATE TABLE worker_team_roles (
  team_id TEXT NOT NULL REFERENCES worker_teams(id),
  role TEXT NOT NULL CHECK(role IN ('coordinator','builder','reviewer','queue','chat-host')),
  agent_id TEXT NOT NULL REFERENCES principals(id),
  label TEXT NOT NULL,
  family TEXT NOT NULL,
  PRIMARY KEY(team_id,role),
  UNIQUE(team_id,agent_id)
) STRICT;
CREATE TABLE worker_team_grants (
  device_id TEXT PRIMARY KEY REFERENCES agent_devices(id),
  team_id TEXT NOT NULL REFERENCES worker_teams(id),
  worker_id TEXT NOT NULL REFERENCES worker_team_workers(worker_id),
  role TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES principals(id),
  granted_at INTEGER NOT NULL,
  retired_at INTEGER,
  FOREIGN KEY(team_id,role) REFERENCES worker_team_roles(team_id,role)
) STRICT;
CREATE UNIQUE INDEX worker_team_current ON worker_team_grants(team_id,worker_id,role)
  WHERE retired_at IS NULL;
