/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Queue: a migration number collision at landing, as pure logic. Several
// Tickets add a store migration at once and take the same next number; when
// the only conflict of the merge is those new migration files plus the
// generated list (schema/index.ts), the Queue moves the candidate's
// migrations to the next free numbers and rewrites the list as text, in the
// format packages/store/scripts/gen-schema.ts writes. Nothing here touches
// a repository or runs a script of it.

/** Where the migrations of hitmeup live: a small descriptor, easy to change. */
export const MIGRATION_LAYOUT = {
  schemaDir: "packages/store/src/schema",
  indexPath: "packages/store/src/schema/index.ts",
  /** The database directories, in the order gen-schema.ts walks them. */
  dbs: ["server", "project", "blobs"],
  /** A migration file name: three digits, the number. */
  file: /^v(\d{3})\.sql$/,
} as const;

export interface MigrationRef {
  db: string;
  number: number;
}

export interface MigrationRename extends MigrationRef {
  from: string;
  to: string;
  toNumber: number;
}

export type RenumberPlan =
  | { kind: "plan"; renames: MigrationRename[] }
  | { kind: "other"; reason: string };

export interface RenumberInput {
  /** The conflicted paths of the merge; null or undefined when git cannot name them. */
  conflicted: readonly string[] | null | undefined;
  /** The paths the candidate added (base..head). */
  added: readonly string[];
  /** The paths in the current base (any path; only the schema ones matter). */
  baseFiles: readonly string[];
}

const other = (reason: string): RenumberPlan => ({ kind: "other", reason });

/** The path of a migration, or the pieces of a path that is one. */
export const migrationPath = (db: string, n: number): string =>
  `${MIGRATION_LAYOUT.schemaDir}/${db}/v${String(n).padStart(3, "0")}.sql`;

export function parseMigrationPath(path: string): MigrationRef | null {
  const prefix = `${MIGRATION_LAYOUT.schemaDir}/`;
  if (!path.startsWith(prefix)) return null;
  const parts = path.slice(prefix.length).split("/");
  const [db, name] = parts;
  if (parts.length !== 2 || db === undefined || name === undefined) return null;
  if (!(MIGRATION_LAYOUT.dbs as readonly string[]).includes(db)) return null;
  const m = MIGRATION_LAYOUT.file.exec(name);
  return m?.[1] === undefined ? null : { db, number: Number(m[1]) };
}

function numbersIn(paths: readonly string[], db: string): number[] {
  const out: number[] = [];
  for (const p of paths) {
    const ref = parseMigrationPath(p);
    if (ref?.db === db) out.push(ref.number);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Decides whether the conflict is only colliding new migrations plus the
 * index, and if so names the renames. In every database that has a collision
 * all the migrations the candidate added are moved, in the candidate's order,
 * to the numbers right above the highest one of the base, so the list has no
 * gap and the order the author wrote is kept. The renames are one set: apply
 * them reading every source first (a target can be another one's source).
 */
export function planRenumber(input: RenumberInput): RenumberPlan {
  const { conflicted, added, baseFiles } = input;
  if (!conflicted || conflicted.length === 0) return other("conflicted paths unknown");
  const addedSet = new Set(added);
  const baseSet = new Set(baseFiles);
  const colliding = new Set<string>();
  let indexConflicts = false;
  for (const path of conflicted) {
    if (path === MIGRATION_LAYOUT.indexPath) {
      indexConflicts = true;
      continue;
    }
    const ref = parseMigrationPath(path);
    if (!ref) return other(`conflict in ${path}`);
    // A migration that conflicts without being new in the candidate and
    // already in the base is an edit of an existing migration.
    if (!addedSet.has(path) || !baseSet.has(path)) {
      return other(`conflict in the existing migration ${path}`);
    }
    colliding.add(path);
  }
  if (colliding.size === 0)
    return other("the migration list conflicts without a colliding migration");
  if (!indexConflicts)
    return other("colliding migrations without a conflict in the migration list");

  const dbs = new Set<string>();
  for (const path of colliding) dbs.add((parseMigrationPath(path) as MigrationRef).db);
  const renames: MigrationRename[] = [];
  for (const db of MIGRATION_LAYOUT.dbs) {
    if (!dbs.has(db)) continue;
    const baseMax = Math.max(0, ...numbersIn(baseFiles, db));
    const mine = numbersIn(added, db);
    mine.forEach((number, i) => {
      const toNumber = baseMax + 1 + i;
      renames.push({
        db,
        number,
        toNumber,
        from: migrationPath(db, number),
        to: migrationPath(db, toNumber),
      });
    });
  }
  return { kind: "plan", renames };
}

export class IndexRewriteError extends Error {}

const pad = (n: number): string => String(n).padStart(3, "0");
const importLine = (db: string, n: number): string =>
  `import ${db}${pad(n)} from "./${db}/v${pad(n)}.sql" with { type: "text" };`;

function listText(db: string, numbers: readonly number[]): string {
  const head = `export const ${db.toUpperCase()}: readonly Migration[] = [`;
  const entry = (n: number) => `[${n}, ${db}${pad(n)}]`;
  // Biome keeps a one-entry list on one line; gen-schema.ts writes one entry per line.
  if (numbers.length === 1) return `${head}${entry(numbers[0] as number)}];`;
  return [head, ...numbers.map((n) => `  ${entry(n)},`), "];"].join("\n");
}

/**
 * Adds migrations (their final numbers) to the text of the base's index.ts:
 * import lines and list entries, ordered by number, in the format of
 * gen-schema.ts. The rest of the text, including where each database's
 * block sits, stays as it is.
 */
export function addToIndex(text: string, added: readonly MigrationRef[]): string {
  let out = text;
  for (const db of MIGRATION_LAYOUT.dbs) {
    const extra = added.filter((a) => a.db === db).map((a) => a.number);
    if (extra.length === 0) continue;
    out = addToDb(out, db, extra);
  }
  return out;
}

function addToDb(text: string, db: string, extra: readonly number[]): string {
  const lines = text.split("\n");
  const importRe = new RegExp(
    `^import ${db}(\\d{3}) from "\\./${db}/v\\1\\.sql" with \\{ type: "text" \\};$`,
  );
  const first = lines.findIndex((l) => importRe.test(l));
  if (first < 0) throw new IndexRewriteError(`no import of ${db} migrations in the index`);
  const have = lines
    .filter((l) => importRe.test(l))
    .map((l) => Number((importRe.exec(l) as RegExpExecArray)[1]));
  const all = mergeNumbers(db, have, extra);
  const kept = lines.filter((l) => !importRe.test(l));
  kept.splice(first, 0, ...all.map((n) => importLine(db, n)));

  const joined = kept.join("\n");
  const listRe = new RegExp(
    `export const ${db.toUpperCase()}: readonly Migration\\[\\] = \\[[\\s\\S]*?\\];`,
  );
  const m = listRe.exec(joined);
  if (!m) throw new IndexRewriteError(`no ${db.toUpperCase()} list in the index`);
  const listed = [...m[0].matchAll(/\[(\d+), \w+\]/g)].map((x) => Number(x[1]));
  const final = mergeNumbers(db, listed, extra);
  return joined.slice(0, m.index) + listText(db, final) + joined.slice(m.index + m[0].length);
}

function mergeNumbers(db: string, have: readonly number[], extra: readonly number[]): number[] {
  const all = [...have, ...extra].sort((a, b) => a - b);
  for (let i = 1; i < all.length; i++) {
    if (all[i] === all[i - 1])
      throw new IndexRewriteError(`${db} migration ${all[i]} is twice in the index`);
  }
  return all;
}
