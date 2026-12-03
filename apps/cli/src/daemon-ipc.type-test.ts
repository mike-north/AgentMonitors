// Included by the CLI's tsc check.
import { callDaemon, callDaemonAtSocket } from './daemon-ipc.js';

/** @internal */
export async function checkDaemonMethodTypes(): Promise<void> {
  const sessions = await callDaemon('session.list', {});
  sessions[0]?.baselineAt.toISOString();

  const events = await callDaemon('events.list', {
    workspacePath: '/workspace',
    since: new Date(),
  });
  events[0]?.createdAt.toISOString();
  // @ts-expect-error Event replies carry event records, without session fields.
  void events[0]?.baselineAt;

  // @ts-expect-error The workspace filter must be spelled workspacePath.
  await callDaemon('events.list', { workpacePath: '/workspace' });
  // @ts-expect-error The since filter only accepts Date, string or number.
  await callDaemon('events.list', { since: { year: 2026 } });
  // @ts-expect-error A no-param method accepts an empty object.
  await callDaemon('session.list', { sessionId: 's' });
  // @ts-expect-error A scoped post requires a workspace and key.
  await callDaemonAtSocket('/daemon.sock', 'messages.postScoped', {
    sessionId: 's',
    body: 'Update',
  });
}

/** @internal */
export async function checkUnionMethodTypes(
  method: 'session.close' | 'events.list',
): Promise<void> {
  const request:
    | [method: 'session.close', params: { sessionId: string }]
    | [method: 'events.list', params: { workspacePath: string }] =
    method === 'session.close'
      ? [method, { sessionId: 's' }]
      : [method, { workspacePath: '/workspace' }];
  await callDaemon(...request);
  await callDaemonAtSocket('/daemon.sock', ...request);

  // @ts-expect-error A workspace filter alone cannot close a session.
  await callDaemon(method, { workspacePath: '/workspace' });
  // @ts-expect-error An explicit socket still requires a matching method and params pair.
  await callDaemonAtSocket('/daemon.sock', method, {
    workspacePath: '/workspace',
  });
}
