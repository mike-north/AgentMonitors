# Codex live acceptance run

A live run on the maintainer's Mac on 2026-11-29, with Codex CLI 0.172.0, the managed app-server
daemon 0.172.0, and AgentMon CLI 0.13.1 built from this branch. A file-fingerprint monitor change
was delivered into a running Codex TUI session by app-server push, and the agent in that session
acknowledged it with `agentmonitors events ack`. Desktop delivery was not exercised. The reason is
below.

## Host conditions

- **Daybreak.** The user's Codex configuration enables Daybreak. Over `--remote`, the TUI checks
  Daybreak support for the selected model on the connected server. It refused every turn with
  "Daybreak support for model … could not be confirmed by the connected server". This happened
  with both `gpt-6.2-sol` and `gpt-6.1-terra`. Starting the TUI with `-c daybreak=false` fixed it.
  With `--remote`, that override did not move the TUI into embedded mode. Its thread was listed by
  `thread/loaded/list` on the shared control socket, and turns completed. A thread started directly
  over the control socket completed a turn with Daybreak at its default.
- **Folder trust and hook approval.** A folder that contains `.codex` makes the `--remote` TUI ask
  "Trust this folder? … Your trust decision will be saved". Neither a dotted nor an inline-table
  `-c projects` override suppressed the prompt. Individual hook approvals are also stored in the
  user's Codex configuration (`hooks.state`). This run did not change the user's configuration, so
  project hooks did not load.

## TUI push

1. Workspace: an empty directory under `/tmp`, set up with `agentmonitors init --host codex`.
   That command enabled monitoring and wrote `.codex/hooks.json`. `.codex` was then moved out of the
   workspace so that the TUI would start without a trust prompt. A high-urgency file-fingerprint
   monitor watched `watched.txt` every 5s with a 5s settle.
2. Session: `codex --remote unix://<shared control socket> -m gpt-6.1-terra -c daybreak=false`.
   `/status` reported the session ID. The same ID was listed as a loaded thread whose `cwd` was the
   workspace.
3. **Registration by hand.** Project hooks were not loaded, so SessionStart did not fire from
   Codex. The installed SessionStart command, `agentmonitors hook session-start --host codex`, was
   run in the workspace by hand. Its stdin was a SessionStart payload with the probe's field set
   (`session_id`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `source`,
   `transcript_path`) and the TUI's session ID. This exercises the command that Codex would run,
   not Codex invoking it: automatic hook registration was not exercised. It registered the lead
   session and started the daemon. `doctor` reported
   `Host mode: shared-daemon`.
4. A turn was started that ran `sleep 75`. About eight seconds into it, at 09:03:39Z, a line was appended
   to `watched.txt`. While the turn was active, `doctor` reported the Codex route as
   `app-server push`. No AgentMon hook ran in this session: the workspace had no hooks and the hook
   transport never reported in. The delivery therefore came through the app-server.

Transcript excerpt from the TUI, with the turn's unrelated tool output trimmed:

```text
› Run the shell command: sleep 75. When it finishes, report any new messages you received during the wait, then say done.
• I’ll wait for the command to finish, then report any messages received during the wait.
› AgentMon
  ### watch-file (high)
  Watch file
  File changed: /private/tmp/am-live-TzBc/watched.txt
  watched.txt changed. Review what changed.
  After handling the events shown, acknowledge them with agentmonitors events ack --session '01M8K8PMR2B8D2PKARG9Y7G3D1' --socket '…/agentmonitors.sock' --event-ids '01M8K8QPA6M231H5A5YGPBFE5H'.
• A file-change alert arrived during the wait. I’ll inspect the change and acknowledge the event after handling it.
• Explored
  └ Read watched.txt
• Ran agentmonitors events ack --session '01M8K8PMR2B8D2PKARG9Y7G3D1' --socket '…/agentmonitors.sock' --event-ids '01M8K8QPA6M231H5A5YGPBFE5H'
  └ Acknowledged events.
• Ran sleep 75
• During the wait, I received an AgentMon alert that watched.txt changed. … I acknowledged the event.
  The sleep 75 command finished.
  Done.
```

The TUI also printed `Hook failed` lines. They came from hooks in the user's own Codex
configuration, which are unrelated to AgentMon and also appeared in sessions without AgentMon.

## Acknowledgement

After the turn, `agentmonitors events list` showed the event as `deliveryState: acknowledged`, and
`doctor` showed `unread/claimed/acked=0/0/1` for the monitor. The agent in the session ran
`agentmonitors events ack`, the command named in the delivered text. Once the thread was idle,
`doctor` reported `Codex push is active-turn-only; the thread is idle` with `idleDelivery: hooks`,
as 006 §11.8 specifies. The session was then ended with the installed SessionEnd command, run by
hand with a SessionEnd payload, and the daemon was stopped.

## Desktop

Not reachable in this run. On this Mac, the desktop app (ChatGPT.app's bundled Codex) was measured
running its own app-server with no external endpoint ([`defaultSocket.desktop`](../../experiments/host-probe/results/codex-cli-0.172.0.json)).
Desktop sessions can therefore be reached only through hooks. Hooks load only for a trusted folder
whose individual hooks are approved, and both decisions are saved to the user's Codex
configuration. This run did not change that configuration, so desktop hook delivery is still
unverified.
