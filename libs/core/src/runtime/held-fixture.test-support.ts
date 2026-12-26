import type { Database } from 'better-sqlite3';

/**
 * Change the stored form of held observations, as another release or a damaged
 * disk could. `change` is an SQL expression over `data`. `position` picks one
 * observation, counted from 0 in the order they were held.
 */
export function editHeldObservations(
  client: Database,
  change: string,
  position?: number,
): void {
  const { changes } = client
    .prepare(
      `UPDATE events_log SET data = ${change}
        WHERE sequence IN (
          SELECT sequence FROM events_log WHERE topic = 'held-observation'
           ORDER BY sequence
           ${position === undefined ? '' : `LIMIT 1 OFFSET ${String(position)}`})`,
    )
    .run();
  if (changes === 0) throw new Error('No observation is held.');
}
