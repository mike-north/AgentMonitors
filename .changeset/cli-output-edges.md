---
'@agentmonitors/cli': patch
---

`monitor test` omits the body size for api-poll `status-code` monitors and no longer crashes when piped into a command such as `head`. `monitor history` prints ISO timestamps without a daemon, and `post` explains that its resurfacing options need `--require-ack`.
