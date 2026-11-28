/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Typed ULID identifiers (crates/hitmeup-proto/src/id.rs). On the wire an id
// is a plain string; a zod schema checks it and gives it its own type, so an
// AccountId cannot be passed where a ProjectId is expected.

import { z } from "zod";
import { isUlid, ulid } from "./ulid.ts";

/** A ULID in its canonical form: upper case, as the Rust crate prints it. */
export const ulidSchema = z
  .string()
  .refine(isUlid, { error: (i) => `not a valid ULID: ${JSON.stringify(i.input)}` })
  .transform((s) => s.toUpperCase());

const idOf = <B extends string>(brand: B) => ulidSchema.brand(brand);

export const AccountId = idOf("AccountId");
export const DeviceId = idOf("DeviceId");
export const ProjectId = idOf("ProjectId");
export const PrincipalId = idOf("PrincipalId");
export const GroupId = idOf("GroupId");
export const MessageId = idOf("MessageId");
export const SessionId = idOf("SessionId");
export const AgentDeviceId = idOf("AgentDeviceId");
export const CeremonyId = idOf("CeremonyId");

export type AccountId = z.infer<typeof AccountId>;
export type DeviceId = z.infer<typeof DeviceId>;
export type ProjectId = z.infer<typeof ProjectId>;
export type PrincipalId = z.infer<typeof PrincipalId>;
export type GroupId = z.infer<typeof GroupId>;
export type MessageId = z.infer<typeof MessageId>;
export type SessionId = z.infer<typeof SessionId>;
export type AgentDeviceId = z.infer<typeof AgentDeviceId>;
export type CeremonyId = z.infer<typeof CeremonyId>;

/** A fresh id of the type that `schema` checks. */
export function newId<S extends z.ZodType>(schema: S): z.output<S> {
  return schema.parse(ulid());
}

/** An id qualified by its project. */
export const canonicalId = <T extends z.ZodType>(id: T) => z.object({ project_id: ProjectId, id });
