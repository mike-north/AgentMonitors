/** Subprocess isolation preserves unrelated command environments. */
import { expect, it } from 'vitest';
import { doctorTestEnv } from './doctor-environment.test-support.js';

it('replaces the command search path only for doctor', () => {
  const env = { PATH: '/host/with-a-cli', HOME: '/fixture' };
  expect(doctorTestEnv(env, ['doctor']).PATH).not.toBe(env.PATH);
  expect(doctorTestEnv(env, ['monitor', 'explain'])).toEqual(env);
});
