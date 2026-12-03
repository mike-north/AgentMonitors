## 2026-11-25 — Distinguish missing replies from unreachable sockets (005 §17) — Refs #592

Manual session, event, claim and watch commands now preserve the distinction between failure to
connect and a written request without a reply. The former retains exit 1 and workspace-daemon
remediation; the latter uses exit 3 and stderr text, with inspection commands for mutations.
Read-only commands identify the unanswered socket as resolved for that request, independent of
later workspace coordination edits. Retry repairs also use exit 3 for unknown
outcomes while retaining their output routing and prohibition on in-process writes.
