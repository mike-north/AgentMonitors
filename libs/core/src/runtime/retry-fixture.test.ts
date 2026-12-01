import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRetryDatabase } from './retry-fixture.test-support.js';

it('closes all retry database connections before the database file is removed', ({
  onTestFinished,
}) => {
  const closes: { fileExists: boolean; openClients: boolean[] }[] = [];
  onTestFinished(() => {
    expect(closes.map(({ fileExists }) => fileExists)).toEqual([true, true]);
    expect(closes.at(-1)?.openClients).toEqual([false, false]);
  });

  const database = createRetryDatabase('agentmon-retry-cleanup-');
  const dbPath = path.join(database.root, 'runtime.db');
  const clients = [database.openDb().client, database.openDb().client];
  for (const client of clients) {
    const close = client.close.bind(client);
    vi.spyOn(client, 'close').mockImplementation(() => {
      const result = close();
      closes.push({
        fileExists: existsSync(dbPath),
        openClients: clients.map(({ open }) => open),
      });
      return result;
    });
  }
});
