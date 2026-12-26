# agentmonitors

[Agent Monitors](https://agentmonitors.io) watches files, endpoints, command output, git updates and
schedules, and tells your AI coding agent when they change.

Requires Node.js 24 or later on macOS or Linux. Native Windows is not supported; on Windows, use
[WSL 2](https://learn.microsoft.com/windows/wsl/install).

## Quick start

Run these in your project directory.

```sh
npm install -g agentmonitors
agentmonitors init --enable-only      # enable monitoring in this project
agentmonitors init config-watch       # scaffold .claude/monitors/config-watch/MONITOR.md
mkdir -p config
[ -f config/app.json ] || echo '{}' > config/app.json   # a file for the monitor to watch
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

Then prove that a change reaches an agent session, start the workspace daemon, and check the
workspace:

```sh
agentmonitors verify config-watch     # prints PASS or FAIL; takes about a minute
agentmonitors daemon run --detach     # stops after 5 minutes with no agent session
sleep 5                               # give it time for the first check
agentmonitors doctor
```

`verify` runs its own temporary daemon and writes a scratch file under `config/`, so `doctor` needs
the workspace daemon to have run. With the
[plugin](https://agentmonitors.io/docs/agent-integration) installed, opening a Claude Code session
starts that daemon for you.

## About this package

This is the package to install. It launches the `agentmonitors` binary from
[`@agentmonitors/cli`](https://www.npmjs.com/package/@agentmonitors/cli), the library behind it.

See the [Agent Monitors documentation](https://agentmonitors.io) for usage.
