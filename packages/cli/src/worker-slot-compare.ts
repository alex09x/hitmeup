/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Whether two slots of a role are the same work. A change of the repository
// link fields (issues intake, GitHub link, working folder, landing mode) does
// not alter work already begun; a change of the URL, the base, the name, the
// profile or the role's agent or device does.

import type { InstallSlot } from "./worker-install.ts";

/** One role of a project on this machine: its entries in installed.json share this key. */
export const roleKey = (s: InstallSlot): string =>
  `${s.grant.project_id}\0${s.role.agent_id}\0${s.role.device_id}`;

/** The two slots hold the same grant and role, field for field. */
export const sameSlot = (a: InstallSlot, b: InstallSlot): boolean =>
  JSON.stringify(a.grant) === JSON.stringify(b.grant) &&
  JSON.stringify(a.role) === JSON.stringify(b.role);

/** The slot as the work sees it: the repo link fields set aside. */
function begun(s: InstallSlot): string {
  const { issues_intake, github, folder, landing, ...repo } = s.grant.repo;
  void issues_intake;
  void github;
  void folder;
  void landing;
  const { agent, agent_id, device_id, recipe, family } = s.role;
  return JSON.stringify([
    { ...s.grant, repo },
    { agent, agent_id, device_id, recipe, family },
  ]);
}

/** The two slots are the same work, whatever their repo link fields say. */
export const sameWork = (a: InstallSlot, b: InstallSlot): boolean => begun(a) === begun(b);
