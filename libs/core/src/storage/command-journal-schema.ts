/** Recognize the released journal layouts before using or adopting their tables (008 §4.2). */
import type Database from 'better-sqlite3';
import { z } from 'zod';

const lifeColumns =
  'life TEXT PRIMARY KEY, workspace TEXT NOT NULL, boot TEXT NOT NULL, owner TEXT NOT NULL';
const journalTables = {
  command_lives: `command_lives (${lifeColumns}, vnode TEXT)`,
  command_pids:
    'command_pids (life TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY (life, pid))',
  restart_sweeps:
    'restart_sweeps (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, result TEXT NOT NULL)',
};
type JournalTable = keyof typeof journalTables;

/** Catalog input for the released journal schema check (008 §4.2). @internal */
export const commandJournalCatalog = `
  SELECT lower(name) AS name, type, sql FROM main.sqlite_schema
  WHERE lower(name) IN ('command_lives', 'command_pids', 'restart_sweeps')
    AND type IN ('table', 'view', 'index')`;

const catalogSchema = z.array(
  z.object({
    name: z.enum(['command_lives', 'command_pids', 'restart_sweeps']),
    type: z.string(),
    sql: z.string().nullable(),
  }),
);

function normalizeDefinition(sql: string): string {
  return sql
    .toLowerCase()
    .replaceAll(/[ \t\r\n\f]+/g, ' ')
    .replaceAll(/ ?([(),]) ?/g, '$1')
    .trim();
}

/** Validate known table definitions before reading or adopting a journal (008 §4.2). @internal */
export function inspectCommandJournal(catalog: unknown): {
  readonly tables: ReadonlySet<JournalTable>;
  readonly preVnode: boolean;
} {
  const tables = new Set<JournalTable>();
  let preVnode = false;
  for (const { name, type, sql } of catalogSchema.parse(catalog)) {
    const definition =
      type === 'table' && sql !== null ? normalizeDefinition(sql) : '';
    if (
      name === 'command_lives' &&
      definition ===
        normalizeDefinition(`CREATE TABLE command_lives (${lifeColumns})`)
    ) {
      preVnode = true;
    } else if (
      definition !== normalizeDefinition(`CREATE TABLE ${journalTables[name]}`)
    ) {
      throw new Error(`unexpected command journal schema for ${name}`);
    }
    tables.add(name);
  }
  return { tables, preVnode };
}

/** Migration 3 adopts valid tables already created through a sidecar alias (002 §3.2). @internal */
export function createWorkspaceCommandJournal(sqlite: Database.Database): void {
  const schema = inspectCommandJournal(
    sqlite.prepare(commandJournalCatalog).all(),
  );
  for (const [table, definition] of Object.entries(journalTables)) {
    if (!schema.tables.has(table as JournalTable))
      sqlite.exec(`CREATE TABLE ${definition}`);
  }
  if (schema.preVnode)
    sqlite.exec('ALTER TABLE command_lives ADD COLUMN vnode TEXT');
}
