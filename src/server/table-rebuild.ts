import type Database from "better-sqlite3";
import { logger } from "./logger.js";

interface Column {
  name: string;
}

/**
 * Rebuilds `table` in the shape `createSql` gives, which SQLite cannot reach by
 * ALTER TABLE (a new foreign key, say). Rows `keep` selects move across, column
 * by column where both shapes have it; indexes, triggers and the AUTOINCREMENT
 * counter carry over, so no id is handed out twice. Returns the rows left behind.
 *
 * Run inside a transaction with foreign keys off, then check them: SQLite
 * refuses to change the foreign_keys pragma inside a transaction.
 */
export function rebuildTable(
  db: Database.Database,
  table: string,
  createSql: (name: string) => string,
  keep = "1",
): number {
  const next = `${table}__rebuild`;
  db.exec(`DROP TABLE IF EXISTS ${next}`);
  db.exec(createSql(next));
  const oldColumns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Column[]).map((c) => c.name));
  const columns = (db.prepare(`PRAGMA table_info(${next})`).all() as Column[])
    .map((c) => c.name)
    .filter((name) => oldColumns.has(name))
    .join(", ");
  const before = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const moved = db
    .prepare(`INSERT INTO ${next} (${columns}) SELECT ${columns} FROM ${table} WHERE ${keep}`)
    .run().changes;
  const schema = db
    .prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ? AND sql IS NOT NULL")
    .pluck()
    .all(table) as string[];
  const hasSequence = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get() !== undefined;
  const sequence = hasSequence
    ? (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").pluck().get(table) as number | undefined)
    : undefined;
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${next} RENAME TO ${table}`);
  for (const sql of schema) db.exec(sql);
  if (sequence !== undefined) {
    db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(table);
    const highest = db.prepare(`SELECT IFNULL(MAX(id), 0) FROM ${table}`).pluck().get() as number;
    db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, Math.max(sequence, highest));
  }
  return before - moved;
}

/** Whether `table` has a foreign key on `column` that points at `parent`. */
export function hasForeignKey(db: Database.Database, table: string, column: string, parent: string): boolean {
  const keys = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ from: string; table: string }>;
  return keys.some((key) => key.from === column && key.table === parent);
}

interface ForeignKey {
  table: string;
  from: string;
  to: string | null;
  on_delete: string;
}

/** The repair a row whose parent is gone gets, as if the key had held: its column cleared, or the row removed. */
function repairBrokenKeys(db: Database.Database, table: string, parent: string): string {
  const keys = (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as ForeignKey[]).filter(
    (key) => key.table === parent,
  );
  const lines: string[] = [];
  for (const key of keys) {
    const to = key.to ?? "rowid";
    const broken = `${key.from} IS NOT NULL AND ${key.from} NOT IN (SELECT ${to} FROM ${parent})`;
    if (key.on_delete === "SET NULL") {
      const n = db.prepare(`UPDATE ${table} SET ${key.from} = NULL WHERE ${broken}`).run().changes;
      if (n > 0) lines.push(`Cleared ${key.from} of ${n} ${table} row(s) whose ${parent} row is missing`);
    } else {
      const n = db.prepare(`DELETE FROM ${table} WHERE ${broken}`).run().changes;
      if (n > 0) lines.push(`Removed ${n} ${table} row(s) whose ${parent} row is missing`);
    }
  }
  return lines.join("; ");
}

/**
 * Runs `work` in one transaction with foreign keys off. A row of `tables` it
 * leaves naming a missing parent is repaired the way the key would have
 * handled the parent's delete, and logged; one it cannot repair stops the
 * commit.
 */
export function transactionCheckingForeignKeys<T>(db: Database.Database, tables: readonly string[], work: () => T): T {
  const enforced = db.pragma("foreign_keys", { simple: true }) === 1;
  db.pragma("foreign_keys = OFF");
  const brokenRows = () =>
    tables.flatMap(
      (table) => db.prepare(`PRAGMA foreign_key_check(${table})`).all() as Array<{ table: string; parent: string }>,
    );
  try {
    return db.transaction(() => {
      const result = work();
      // A removed row can leave its own children dangling, so check again until nothing is.
      for (let pass = 0; pass < tables.length + 1; pass++) {
        const broken = brokenRows();
        if (broken.length === 0) return result;
        const pairs = new Set(broken.map((row) => `${row.table}\u0000${row.parent}`));
        for (const pair of pairs) {
          const [table, parent] = pair.split("\u0000");
          const repaired = repairBrokenKeys(db, table, parent);
          if (repaired) logger.warn("system", repaired);
        }
      }
      const broken = brokenRows();
      if (broken.length > 0)
        throw new Error(`${broken.length} row(s) of ${broken[0].table} point at missing ${broken[0].parent} rows`);
      return result;
    })();
  } finally {
    if (enforced) db.pragma("foreign_keys = ON");
  }
}
