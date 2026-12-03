---
'@agentmonitors/cli': patch
'@agentmonitors/core': minor
---

The Claude Code channel opens the session transcript before reserving work. The send and confirmation share a five-second deadline. The channel commits monitor claims when it finds the host's channel-origin user entry for its MCP server and the push's `delivery_id`. An unconfirmed push releases monitor work to hooks and stops delivery through that channel process. Claude's `session start` and `hook deliver` handlers supply the transcript path.

`doctor` reports the channel route and counts a channel as listening while the route is confirmed. If a previously confirmed process loses its transcript, `doctor` calls for a restart. `verify` reports the route as unavailable when it cannot read the transport registry.

`@agentmonitors/core` adds `scanClaudeTranscriptForChannelPush`, `isClaudeTranscriptPathForSession`, `isChannelDeliveryId`, and `CHANNEL_DELIVERY_ID_META_KEY` for matching Claude Code transcript evidence.
