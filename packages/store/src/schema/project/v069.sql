/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
CREATE TABLE work_sources (
 run_id TEXT PRIMARY KEY,
 item_kind TEXT NOT NULL,
 item_id TEXT NOT NULL,
 agent_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 machine TEXT,
 mode TEXT NOT NULL,
 family TEXT,
 tool TEXT,
 model TEXT,
 created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX work_sources_item ON work_sources(item_id,created_at);
CREATE INDEX work_sources_device ON work_sources(device_id,created_at);
CREATE TABLE work_reported_devices (
 agent_id TEXT NOT NULL, device_id TEXT NOT NULL, method TEXT NOT NULL,
 session_id TEXT NOT NULL, machine TEXT, tool TEXT, model TEXT, seen_at INTEGER NOT NULL,
 PRIMARY KEY(agent_id,device_id,method)
) STRICT;
ALTER TABLE work_log ADD COLUMN run_id TEXT;
INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,machine,mode,family,created_at)
 SELECT id,'ticket',ticket_id,agent_id,device_id,machine,mode,family,created_at FROM work_runs;
INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,mode,created_at)
 SELECT id,'request',request_id,agent_id,device_id,'isolated',0 FROM work_shape_runs;
UPDATE work_log SET run_id=(SELECT r.id FROM work_runs r WHERE r.ticket_id=work_log.item_id AND
 (work_log.note='run '||r.id OR work_log.note='run '||r.id||' ('||r.mode||')'))
 WHERE item_kind='ticket' AND op IN ('claimed','run_ended');
CREATE INDEX work_queue_board ON work_queue(ticket_id,phase,id);
CREATE TABLE work_setup_epoch (id INTEGER PRIMARY KEY CHECK(id=1), public_rev INTEGER NOT NULL, rights_rev INTEGER NOT NULL) STRICT;
INSERT INTO work_setup_epoch VALUES(1,0,0);
CREATE TRIGGER work_setup_work_repos_insert AFTER INSERT ON work_repos
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_work_repos_update AFTER UPDATE ON work_repos
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_work_repos_delete AFTER DELETE ON work_repos
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_work_profiles_insert AFTER INSERT ON work_profiles
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_work_runners_insert AFTER INSERT ON work_runners
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_work_runners_update AFTER UPDATE ON work_runners
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_work_runners_delete AFTER DELETE ON work_runners
BEGIN UPDATE work_setup_epoch SET public_rev=public_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_functional_roles_insert AFTER INSERT ON functional_roles
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_functional_roles_delete AFTER DELETE ON functional_roles
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_capabilities_insert AFTER INSERT ON capabilities
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_capabilities_delete AFTER DELETE ON capabilities
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_group_members_insert AFTER INSERT ON group_members
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_group_members_update AFTER UPDATE ON group_members
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_group_members_delete AFTER DELETE ON group_members
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_principals_update AFTER UPDATE OF paused_at,removed_at,audit,role ON principals
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_agent_devices_update AFTER UPDATE OF revoked_at ON agent_devices
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_groups_insert AFTER INSERT ON groups
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_groups_update AFTER UPDATE OF history,archived_at ON groups
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_shared_groups_insert AFTER INSERT ON shared_groups
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
CREATE TRIGGER work_setup_shared_groups_delete AFTER DELETE ON shared_groups
BEGIN UPDATE work_setup_epoch SET rights_rev=rights_rev+1 WHERE id=1; END;
