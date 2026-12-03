import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeDocker } from './docker-probe.js';

import {
  runSmokeContainer,
  SMOKE_TEST_TIMEOUT_MS,
  assertSmokeContainerSuccess,
} from './fixtures/smoke-container.js';

const dockerProbe = probeDocker();
const dockerScriptPath = path.join(
  __dirname,
  'fixtures',
  'cli-docker-smoke.sh',
);

describe.skipIf(dockerProbe !== 'available')(
  `Docker runtime smoke${dockerProbe === 'available' ? '' : ` (skipped: Docker probe ${dockerProbe === 'timed-out' ? 'timed out' : 'failed'})`}`,
  () => {
    it(
      'installs real Claude Code in a clean home directory and exercises AgentMon end-to-end',
      async () => {
        const script = readFileSync(dockerScriptPath, 'utf-8');

        const result = await runSmokeContainer(script);
        assertSmokeContainerSuccess(result);

        expect(result.stdout).toContain('CLAUDE_VERSION=');
        expect(result.stdout).toContain('STATUS_RUNNING=true');
        expect(result.stdout).toContain('EVENT_COUNT=1');
        expect(result.stdout).toContain('CLAIM_URGENCY=normal');
      },
      SMOKE_TEST_TIMEOUT_MS,
    );
  },
);
