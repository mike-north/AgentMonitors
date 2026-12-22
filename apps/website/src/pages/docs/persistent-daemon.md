---
title: Persistent Daemon
description: Keep a workspace's Agent Monitors daemon running under systemd (Linux) or launchd (macOS), with or without an open agent session.
---

# Run a persistent daemon

With the Claude Code plugin you don't need this page: a session starts the daemon, and the daemon
stops itself when it is no longer in use. Use a persistent daemon when monitors must keep running
while no agent session is attached, such as on an always-on machine or a CI host.

Here a service manager (systemd on Linux, launchd on macOS) starts the daemon, restarts it when it
exits, and stops it when you ask. Each service covers one workspace.

## Before you start

Run these from the workspace.

1. Enable monitoring, if you haven't. The file `.claude/agentmonitors.local.md` needs
   `enabled: true` in its frontmatter (see [Getting Started](/docs/getting-started)). Without it, a
   daemon you start uses the shared global socket and database instead of the workspace's own.
2. Note the absolute paths the service needs. Service managers don't read your shell profile.

   ```bash
   pwd -P                    # the workspace
   command -v node           # Node.js
   command -v agentmonitors  # the CLI
   ```

3. Stop any daemon already running for this workspace, such as one a session started. Only one
   daemon can serve a workspace's socket. If none is running, the command fails with a connection
   error, which you can ignore.

   ```bash
   agentmonitors daemon stop
   ```

The service runs `daemon run` in the foreground with `--reap-after-ms 0`:

- **Don't add `--detach`.** A service manager supervises the process it starts. With `--detach` that
  process exits once a background child is serving, so the manager isn't supervising the daemon.
- **`--reap-after-ms 0` disables idle self-stop.** `daemon run` defaults to 300000 (5 minutes) and
  does not read `reap-after-ms` from the local file, so the flag has to be in the service definition.

## Linux: systemd user unit

Save this as `~/.config/systemd/user/agentmonitors-my-project.service`. `%h` is your home
directory. Replace the workspace path, the Node.js path, the CLI path, and `PATH`.

```ini
[Unit]
Description=Agent Monitors daemon for my-project
StartLimitIntervalSec=0

[Service]
Type=exec
WorkingDirectory=%h/my-project
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/node /usr/local/bin/agentmonitors daemon run --workspace %h/my-project --reap-after-ms 0
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
```

`Restart=always` also restarts after a clean exit, and `StartLimitIntervalSec=0` keeps systemd from
giving up after repeated failures.

```bash
systemctl --user daemon-reload
systemctl --user enable --now agentmonitors-my-project
systemctl --user status agentmonitors-my-project
journalctl --user -u agentmonitors-my-project   # daemon output
```

User services normally stop when you log out. On a machine that should keep running them, enable
lingering:

```bash
loginctl enable-linger "$USER"
```

To stop the daemon, or to remove the service:

```bash
systemctl --user stop agentmonitors-my-project
systemctl --user disable --now agentmonitors-my-project
```

## macOS: launchd agent

Save this as `~/Library/LaunchAgents/io.agentmonitors.my-project.plist`. launchd does not expand `~`
or `$HOME`, so write every path in full, including in `PATH`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.agentmonitors.my-project</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/usr/local/bin/agentmonitors</string>
    <string>daemon</string>
    <string>run</string>
    <string>--workspace</string>
    <string>/Users/you/my-project</string>
    <string>--reap-after-ms</string>
    <string>0</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/you/my-project</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/agentmonitors-my-project.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/agentmonitors-my-project.log</string>
</dict>
</plist>
```

`KeepAlive` restarts the daemon after any exit. `Umask` 63 is octal `077`, which keeps new files
readable only by you.

```bash
PLIST=~/Library/LaunchAgents/io.agentmonitors.my-project.plist
plutil -lint "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl print "gui/$(id -u)/io.agentmonitors.my-project"
```

To stop the daemon and unload the agent:

```bash
launchctl bootout "gui/$(id -u)/io.agentmonitors.my-project"
```

A launch agent runs while you are logged in.

## The service and your hooks must agree

Session hooks and CLI commands must reach the same socket and database as the service. For an
enabled workspace with no overrides, both are derived from the workspace's absolute path, under:

```text
${XDG_DATA_HOME:-~/.local/share}/agentmonitors/workspaces/<hash>/
```

A `socket:` or `db:` value in `.claude/agentmonitors.local.md` takes precedence, and the service and
the hooks both read that file. A very long socket path is replaced by a shorter one under `/tmp`.

To keep them in agreement:

- Give `--workspace` the path `pwd -P` printed. A different spelling of the same directory, such as
  one through a symlink, gives a different hash.
- If your shell sets `XDG_DATA_HOME`, set the same value in the service (`Environment=` or
  `EnvironmentVariables`).
- Avoid `AGENTMONITORS_SOCKET` and `AGENTMONITORS_DB`. If you do set them, set them identically for
  the service and for your sessions.

The service's `PATH` and other environment variables are also what your monitors run with. Add
whatever a `command-poll` command or an authenticated source needs.

Check the result from the workspace. The `Pid` should be the service's process, and `Reaping` should
be `disabled`:

```bash
agentmonitors daemon status
agentmonitors doctor
```

On Linux, `systemctl --user show -p MainPID --value agentmonitors-my-project` prints the service's
pid. On macOS, `launchctl print` shows it.

## Idle self-stop, sessions, and channels

By default the daemon stops once it has had no active session and no attached channel for the idle
interval. An attached [channel](/docs/agent-integration) holds off that stop with a heartbeat lease:
the daemon stays up while the channel keeps refreshing it, and for a short grace period afterwards.

With `--reap-after-ms 0` there is no idle stop, so nothing depends on the lease. Ending every
session, or closing every channel, leaves the daemon running. It still exits on
`agentmonitors daemon stop`, on `SIGINT` or `SIGTERM`, or if it crashes, and the service manager
then starts it again. To keep it stopped, use `systemctl --user stop` or `launchctl bootout`.

Session hooks join a running daemon rather than starting a second one. If a hook finds none, for
example while the service is restarting, it can start an unsupervised daemon first. The service
then fails to start and keeps retrying until that daemon stops. To hand over at once, run
`agentmonitors daemon stop` from the workspace.

## Restarts and upgrades

Recorded events and source state are in the database, so they survive a restart. A session that
resumes finds the unread events recorded while it was away.

After upgrading the CLI, restart the service so the daemon and your hooks run the same version:

```bash
systemctl --user restart agentmonitors-my-project                  # Linux
launchctl kickstart -k "gui/$(id -u)/io.agentmonitors.my-project"  # macOS
```
