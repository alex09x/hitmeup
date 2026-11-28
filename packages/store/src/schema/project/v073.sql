/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
-- No backfill: v72 seats and roles have ambiguous provenance and must survive.
CREATE TABLE worker_team_seats (
  group_id TEXT NOT NULL REFERENCES groups(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  PRIMARY KEY(group_id,principal_id)
) STRICT;
CREATE TABLE worker_team_functional_roles (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  role TEXT NOT NULL,
  PRIMARY KEY(principal_id,role)
) STRICT;
-- Explicit independent membership changes transfer ownership from provisioning.
CREATE TRIGGER worker_team_seat_independent AFTER UPDATE OF role,left_at ON group_members BEGIN
  DELETE FROM worker_team_seats WHERE group_id=OLD.group_id AND principal_id=OLD.principal_id;
END;
CREATE TRIGGER worker_team_seat_deleted AFTER DELETE ON group_members BEGIN
  DELETE FROM worker_team_seats WHERE group_id=OLD.group_id AND principal_id=OLD.principal_id;
END;
CREATE TRIGGER worker_team_role_deleted AFTER DELETE ON functional_roles BEGIN
  DELETE FROM worker_team_functional_roles WHERE principal_id=OLD.principal_id AND role=OLD.role;
END;
