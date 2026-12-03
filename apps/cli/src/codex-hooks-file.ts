/** Codex hooks.json shape and the equivalence of installed command handlers. */
import { z } from 'zod';

const events = [
  'PreModelRequest',
  'PostModelRequest',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'Interrupt',
] as const;
const nonnegative = z.union([
  z.number().int().nonnegative(),
  z.bigint().min(0n).max(18446744073709551615n),
]);
const handler = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('command'),
      command: z.string(),
      commandWindows: z.string().nullable().optional(),
      command_windows: z.string().nullable().optional(),
      timeout: nonnegative.nullable().optional(),
      async: z.boolean().optional(),
      statusMessage: z.string().nullable().optional(),
      additionalContextLimit: nonnegative.nullable().optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('mcp_tool'),
      server: z.string(),
      tool: z.string(),
      input: z.record(z.string(), z.unknown()).optional(),
      timeout: nonnegative.nullable().optional(),
      statusMessage: z.string().nullable().optional(),
    })
    .loose(),
  z.object({ type: z.literal('prompt') }).loose(),
  z.object({ type: z.literal('agent') }).loose(),
]);
const group = z
  .object({
    matcher: z.string().nullable().optional(),
    hooks: z.array(handler).optional(),
  })
  .loose();
const hooks = z
  .object(
    Object.fromEntries(
      events.map((event) => [event, z.array(group).optional()]),
    ) as Record<
      (typeof events)[number],
      z.ZodOptional<z.ZodArray<typeof group>>
    >,
  )
  .loose();
const file = z.strictObject({
  description: z.string().nullable().optional(),
  hooks: hooks.optional(),
});

/** Distinguish a JSON floating token from an integral token during validation. */
class JsonFloat {
  constructor(readonly value: number) {}
}

/** Preserve integer precision during validation of MCP inputs. @internal */
export function parseCodexHooks(raw: string): unknown {
  const parse = JSON.parse as (
    text: string,
    reviver: (
      key: string,
      value: unknown,
      context: { source?: string },
    ) => unknown,
  ) => unknown;
  return parse(raw, (_key, value, context) => {
    if (typeof value !== 'number' || context.source === undefined) return value;
    if (!/^-?\d+$/.test(context.source)) return new JsonFloat(value);
    return Number.isSafeInteger(value) ? value : BigInt(context.source);
  });
}

/** Reject invalid known declarations before an installation can be rewritten. @internal */
export function validateCodexHooks(value: unknown): void {
  const parsed = file.parse(value);
  const representable = (value: unknown): boolean => {
    if (value === null) return false;
    if (value instanceof JsonFloat) return Number.isFinite(value.value);
    if (typeof value === 'bigint')
      return value >= -9223372036854775808n && value <= 9223372036854775807n;
    if (Array.isArray(value)) return value.every(representable);
    if (typeof value === 'object')
      return Object.values(value as Record<string, unknown>).every(
        representable,
      );
    return (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 9223372036854775808
    );
  };
  for (const event of events)
    for (const group of parsed.hooks?.[event] ?? [])
      for (const entry of group.hooks ?? []) {
        if (
          entry.type === 'mcp_tool' &&
          entry.input &&
          !representable(entry.input)
        )
          throw new Error('Invalid MCP hook input');
        if (
          entry.type === 'command' &&
          entry.commandWindows !== undefined &&
          entry.command_windows !== undefined
        )
          throw new Error('Duplicate commandWindows');
      }
}

/** Identify a command with the same matching and default execution behavior. @internal */
export function equivalentCodexHook(
  event: string,
  command: string,
  group: Record<string, unknown>,
  handler: Record<string, unknown>,
): boolean {
  const matcher = group['matcher'];
  if (
    event !== 'UserPromptSubmit' &&
    matcher != null &&
    matcher !== '' &&
    matcher !== '*'
  )
    return false;
  return (
    handler['type'] === 'command' &&
    handler['command'] === command &&
    (handler['async'] === undefined || handler['async'] === false) &&
    (handler['timeout'] == null ||
      handler['timeout'] === (event === 'SessionEnd' ? 1 : 600)) &&
    handler['commandWindows'] == null &&
    handler['command_windows'] == null &&
    handler['statusMessage'] == null &&
    (handler['additionalContextLimit'] == null ||
      handler['additionalContextLimit'] === 2500 ||
      ['PreCompact', 'PostCompact', 'SessionEnd'].includes(event))
  );
}
