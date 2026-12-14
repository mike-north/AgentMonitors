/** The shipped channel registration must use the identity assigned by the host. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('configures the host identity derived from the plugin and server names', () => {
  const pluginDir = resolve(
    __dirname,
    '../../../../agent-plugins/agentmonitors',
  );
  const manifest = JSON.parse(
    readFileSync(resolve(pluginDir, '.claude-plugin/plugin.json'), 'utf8'),
  ) as { name: string };
  const config = JSON.parse(
    readFileSync(resolve(pluginDir, '.mcp.json'), 'utf8'),
  ) as { mcpServers: Record<string, { args: string[] }> };
  const entries = Object.entries(config.mcpServers);
  expect(entries).toHaveLength(1);
  const [key, server] = entries[0] ?? ['', { args: [] }];
  expect(server.args).toEqual([
    'channel',
    'serve',
    '--host-server-name',
    `plugin:${manifest.name}:${key}`,
  ]);
});
