# agentmonitors

[Agent Monitors](https://agentmonitors.io) watches files, endpoints, command output, git updates and
schedules, and tells your AI coding agent when they change.

Requires Node.js 24 or later on macOS or Linux. Native Windows is not supported; on Windows, use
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

## About this package

This is the package to install. It launches the `agentmonitors` binary from
[`@agentmonitors/cli`](https://www.npmjs.com/package/@agentmonitors/cli), the library behind it.

See the [Agent Monitors documentation](https://agentmonitors.io) for usage.
