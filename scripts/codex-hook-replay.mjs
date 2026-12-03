/** Extract literal commands from the generated hook configuration for replay. @internal */
export function codexHookCommands(config, events) {
  return events.map((event) => {
    const groups = config?.hooks?.[event];
    const handlers = Array.isArray(groups)
      ? groups.flatMap((group) =>
          Array.isArray(group.hooks) ? group.hooks : [],
        )
      : [];
    const commands = handlers.filter(
      (handler) =>
        handler.type === 'command' && typeof handler.command === 'string',
    );
    if (commands.length !== 1)
      throw new Error(`Expected one generated command for ${event}`);
    return { event, command: commands[0].command };
  });
}

/** Compact hooks are silent, so their event mapping must be asserted directly. @internal */
export function assertCompactCommands(commands) {
  for (const [event, action] of [
    ['PreCompact', 'pre-compact'],
    ['PostCompact', 'post-compact'],
  ]) {
    if (
      !commands
        .get(event)
        ?.endsWith(` hook ${action} --host codex # agentmonitors:codex-hook:v1`)
    )
      throw new Error(`Unexpected ${event} command`);
  }
}
