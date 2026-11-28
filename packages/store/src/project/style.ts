/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The project's style settings (hitmeup-store project/style.rs):
// `style.mode`, `style.max_words`, `style.locale` in meta, read together and
// changed in one transaction.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";

/** Stored style settings; null = not set (the defaults apply). */
export interface StyleSettings {
  mode: string | null;
  max_words: string | null;
  locale: string | null;
}

/** A change: an absent field stays, an empty string clears it. */
export type StyleChange = Partial<Record<keyof StyleSettings, string>>;

const KEYS = { mode: "style.mode", max_words: "style.max_words", locale: "style.locale" } as const;

/**
 * The three settings in ONE statement: SQLite gives a statement one
 * snapshot, so a concurrent update is seen whole or not at all.
 */
function readTx(c: Database): StyleSettings {
  return (
    c
      .query<StyleSettings, [string, string, string]>(
        `SELECT (SELECT value FROM meta WHERE key=?1) AS mode,
                (SELECT value FROM meta WHERE key=?2) AS max_words,
                (SELECT value FROM meta WHERE key=?3) AS locale`,
      )
      .get(KEYS.mode, KEYS.max_words, KEYS.locale) ?? { mode: null, max_words: null, locale: null }
  );
}

/** The style settings, read together. */
export function styleSettings(db: ProjectDb): StyleSettings {
  return read(db, readTx);
}

/**
 * Change the supplied settings in one transaction, after `may` approves with
 * the caller's CURRENT state (else `forbidden`); the settings after the
 * change.
 */
export function updateStyle(
  db: ProjectDb,
  change: StyleChange,
  may: (tx: Database) => boolean,
): StyleSettings {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (!may(tx)) throw new StoreError({ kind: "forbidden" });
      for (const field of ["mode", "max_words", "locale"] as const) {
        const v = change[field];
        if (v === undefined) continue;
        if (v === "") tx.query("DELETE FROM meta WHERE key=?1").run(KEYS[field]);
        else
          tx.query(
            `INSERT INTO meta(key, value) VALUES (?1,?2)
                             ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          ).run(KEYS[field], v);
      }
      return readTx(tx);
    }),
  );
}
