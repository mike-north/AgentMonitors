/** `AgentMonitorRuntime.close()` lets a host release one workspace's database (002 §10.8). */
import { expect, it } from 'vitest';
import { SourceRegistry } from '../observation/registry.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const open = () =>
  new AgentMonitorRuntime(
    new RuntimeStore(createDb(':memory:')),
    new SourceRegistry(),
  );

it('closes only its own database, once', () => {
  const closed = open();
  const other = open();
  expect(closed.listSessions()).toEqual([]);

  closed.close();
  expect(() => {
    closed.close();
  }).not.toThrow();

  expect(() => closed.listSessions()).toThrow(/not open/);
  expect(other.listSessions()).toEqual([]);
  other.close();
});
