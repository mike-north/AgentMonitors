# Codex live acceptance run

Two live runs on the maintainer's Mac on 2026-11-29, with Codex CLI 0.172.0, the managed app-server
daemon 0.172.0, and AgentMon CLI 0.13.1 built from this branch.

- The [first run](#tui-push) delivered a file-fingerprint monitor change into a running Codex TUI
  session by app-server push, and the agent in that session acknowledged it with
  `agentmonitors events ack`. Project hooks were not loaded, so its SessionStart was run by hand.
- The [hook-driven run](#hook-driven-run) trusted one throwaway workspace and approved its project
  hooks. Codex itself ran SessionStart and SessionEnd. The run repeated the mid-turn push and
  acknowledgement, and a normal-urgency event was delivered at UserPromptSubmit while the thread was
  idle. The user's Codex configuration was restored byte for byte afterwards.

Desktop delivery was not exercised. The reason is [below](#desktop).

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
  user's Codex configuration (`hooks.state`). The first run did not change the user's configuration, so
  project hooks did not load. The hook-driven run accepted both for its workspace only and then
  restored the configuration.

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
   not Codex invoking it: automatic hook registration was not exercised in this run. The
   [hook-driven run](#hook-driven-run) exercised it. It registered the lead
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

## Hook-driven run

1. **Configuration backup.** The user's Codex `config.toml` was hashed and copied before any
   prompt was accepted (SHA-256 `f579993636f53790af3dcf552d887a8a763dcc1ac8782afd9293b30294f04e14`).
2. **Workspace.** A new git repository under `/tmp` was set up with `agentmonitors init --host codex`.
   It had a high-urgency file-fingerprint monitor on `watched.txt` and a normal-urgency one on
   `notes.txt`, both polled every 5s with a 5s settle.
3. **Hook commands by absolute path.** In `--remote` mode the shared app-server daemon runs project
   hooks with its own `PATH`. On this Mac, bare `agentmonitors` on that `PATH` resolved to an older
   installed CLI (0.10.0) with no `--host codex`. The workspace's `.codex/hooks.json` therefore
   called this branch's CLI by absolute path. The rest of each command was unchanged from what
   `init` writes. Because of that change, `doctor` reported the workspace hooks as not installed.
   Both behaviors are tracked in #700. A thin wrapper around the CLI recorded each invocation's exit
   code, output size and payload `session_id`, `cwd` and `hook_event_name`. It did not record
   payload bodies.
4. **Trust and approval.** The TUI was started in the workspace with
   `codex --remote unix://<shared control socket> -m gpt-6.1-terra -c daybreak=false`. The folder
   trust prompt was accepted. Codex then listed seven hooks needing review, one per event in the
   workspace file, and all seven were approved. The configuration then differed from the backup only
   by that folder's `trust_level` entry and the seven `hooks.state` entries for its `hooks.json`.
5. **SessionStart from Codex.** After the first prompt, `doctor` reported an active lead session for
   the Codex thread, `Host mode: shared-daemon`, and nothing had been run by hand. A fresh thread
   (`/new`) then repeated this with the invocation record running. The app-server daemon ran
   `hook session-end --host codex` for the previous thread and `hook session-start --host codex` for
   the new one. Both exited 0, and `session list` showed the new thread as the active lead.
6. **Mid-turn push.** A turn ran `sleep 75`. About eight seconds in, a line was appended to
   `watched.txt`. While the turn was active, `doctor` reported the route as `app-server push`. The
   TUI showed the AgentMon block for `watch-file (high)` with its scoped acknowledgement command,
   and the agent ran that command. Every AgentMon hook invocation in this turn exited 0 with empty
   output, so the delivery came through the app-server, not a hook. The event ended
   `acknowledged`.
7. **Idle delivery at UserPromptSubmit.** With the thread idle, a line was appended to `notes.txt`.
   Within ten seconds the normal event was unread, and `doctor` reported the route as hook fallback:
   `Codex push is active-turn-only; the thread is idle`. Nothing was pushed while idle. The next
   prompt's UserPromptSubmit hook printed 494 bytes, and the event moved to `claimed`. The agent ran
   the listed `events list … --unread` and then `events ack`, and the event ended `acknowledged`.
8. **Exit and restore.** `/exit` ran the SessionEnd hook from Codex, and the AgentMon daemon was
   stopped. The configuration was compared with the backup again. Its only differences were the
   entries from step 4, so the backup was written back. Afterwards the file was byte-identical to the
   backup (SHA-256 `f579993636f53790af3dcf552d887a8a763dcc1ac8782afd9293b30294f04e14`). With the
   entries in place it had hashed to
   `7d5c1d0cdb4b8e505a402d7567e73563a9acf816fccb2f809f171d3852e5fd67`.

Transcript excerpt from the idle delivery, with the tool output trimmed:

```text
› If any AgentMon messages reached you with this prompt, list them and acknowledge them exactly as their instructions say; otherwise say none. Then say done.
• I’ll check the pending AgentMon events and handle them before acknowledging them.
• Ran agentmonitors events list --session 01M8MSKKARNDDVJ4SHF08V4GAA --socket '…/agentmonitors.sock' --unread
• Ran agentmonitors events ack --session 01M8MSKKARNDDVJ4SHF08V4GAA --socket '…/agentmonitors.sock'
  └ Acknowledged events.
• Watch notes: notes.txt changed. … Acknowledged.
  done
```

Two further observations:

- Codex also ran this workspace's approved PreToolUse and PostToolUse hooks for an internal thread
  whose `cwd` was the Codex memories directory. AgentMon emitted nothing for those calls, because
  that directory is not an enabled workspace.
- The TUI's `Hook failed` lines came from the user's own Codex hooks. Every AgentMon invocation in
  the record exited 0.

## Desktop

Not reachable in this run. On this Mac, the desktop app (ChatGPT.app's bundled Codex) was measured
running its own app-server with no external endpoint ([`defaultSocket.desktop`](../../experiments/host-probe/results/codex-cli-0.172.0.json)).
Desktop sessions can therefore be reached only through hooks. Hooks load only for a trusted folder
whose individual hooks are approved, and both decisions are saved to the user's Codex
configuration. The hook-driven run trusted only a CLI workspace and did not use the desktop app, so
desktop hook delivery is still unverified.
