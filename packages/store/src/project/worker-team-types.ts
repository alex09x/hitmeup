/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shapes of a worker team (hitmeup-store project/worker_team.rs): the
// five roles, the recipe of each, and what provisioning takes and gives.

import { type GitAuthor, type RepoLink, ulid } from "@hitmeup/proto";
import { StoreError } from "../error.ts";
import type { Profile, Repo } from "./work-setup.ts";

/** The roles, in their fixed order. */
export const WORKER_ROLES = ["coordinator", "builder", "reviewer", "queue", "chat-host"] as const;

export type WorkerRole = (typeof WORKER_ROLES)[number];

export function parseRole(s: string): WorkerRole {
  const role = WORKER_ROLES.find((r) => r === s);
  if (role === undefined) throw new StoreError({ kind: "invalid", message: "worker role" });
  return role;
}

/** Exact selectors only; generated names never implicitly adopt existing agents. */
export type AdoptPrincipal = { id: string } | { name: string };

export interface WorkerRecipe {
  role: WorkerRole;
  label: string;
  family: string;
  adopt: AdoptPrincipal | null;
  /** Replace this role's agent/recipe, retiring only managed devices. */
  override_role: boolean;
}

export interface WorkerTeamInput {
  owner_account: string;
  actor: string;
  worker_id: string;
  /** Raw Ed25519 public key; decode URL-safe base64 at the transport boundary. */
  public_key: Uint8Array;
  /** Null means the private project-local group `dev`. */
  group_name: string | null;
  repo: string;
  repo_url: string;
  author: GitAuthor | null;
  /** The GitHub link, folder and landing mode to set on the binding; left out: they stay as they are. */
  link?: RepoLink;
  base: string;
  profile: string;
  /** Exact existing revision, or latest; new profiles start at revision 1. */
  profile_rev: number | null;
  /** Pre-validated approved checks JSON and timeout. */
  checks: string;
  timeout_s: number;
  /** The machine's owner asked to move the existing team to this template. */
  rebind_template: boolean;
  recipes: readonly WorkerRecipe[];
}

export interface WorkerGrant {
  role: WorkerRole;
  agent_id: string;
  device_id: string;
  label: string;
  family: string;
}

export interface WorkerTeam {
  id: string;
  group_id: string;
  repo: Repo;
  profile: Profile;
  grants: WorkerGrant[];
}

export const newId = () => ulid();
