# @agentmonitors/cli

The `agentmonitors` command-line interface: validate and scan monitors, run the daemon, query
events, and deliver signals into Claude Code sessions via hooks/MCP.

Most users should install the short, unscoped
[`agentmonitors`](https://www.npmjs.com/package/agentmonitors) package instead — it's a thin
launcher for this one. Install only one of the two globally: both provide the `agentmonitors`
binary.

## Requirements

Node.js `>=24`, on macOS or Linux. Native Windows is not supported; on Windows, use
[WSL 2](https://learn.microsoft.com/windows/wsl/install).

## Quick start

Run these in your project directory.

```sh
npm install -g agentmonitors
agentmonitors init                    # enable monitoring in this project
agentmonitors init config-watch       # scaffold .claude/monitors/config-watch/MONITOR.md
```

Replace `.claude/monitors/config-watch/MONITOR.md` with:

```markdown
---
name: Config file watcher
watch:
  type: file-fingerprint
  globs:
    - 'config/**/*.json'
urgency: high
---

A config file changed. Review the diff and check whether the build is affected.
```

Then prove that a change reaches an agent session, and check the workspace:

```sh
agentmonitors verify config-watch     # prints PASS or FAIL; takes about a minute
agentmonitors doctor
```

`verify` runs its own temporary daemon and writes a scratch file under `config/`. Because that daemon
is separate, `doctor` still reports your monitor as `never observed` until your workspace daemon
runs: it starts when a Claude Code session opens with the
[plugin](https://agentmonitors.io/docs/agent-integration) installed, or with
`agentmonitors daemon run`.

## Documentation

- [agentmonitors.io](https://agentmonitors.io) — getting started, authoring monitors, end-to-end
  delivery
- [CLI reference](https://agentmonitors.io/docs) /
  [`docs/specs/005-cli-reference.md`](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/005-cli-reference.md)

## License

MIT © Mike North
