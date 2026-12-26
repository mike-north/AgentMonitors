## 2026-12-26 — A TCP socket value binds loopback only (002 §10)

A numeric `--socket` or `AGENTMONITORS_SOCKET` value (a TCP port) previously bound all interfaces
with no authentication. It now binds `127.0.0.1` only, and only an all-digit value counts as a
port (an empty value no longer reads as port 0).

Validated by the TCP-port case in `apps/cli/src/daemon-ipc.test.ts`.
