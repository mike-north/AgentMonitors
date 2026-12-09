---
'@agentmonitors/cli': patch
'@agentmonitors/core': minor
---

The Claude Code channel opens the session transcript before reserving work. Once the channel prepares a delivery, it attempts the send even if the transcript is lost. The send and confirmation share a five-second deadline. The channel commits monitor claims when it finds the host's channel-origin user entry for the exact configured host server identity and the push's `delivery_id`. The shipped plugin configures its plugin-qualified identity explicitly. An unconfirmed push leaves monitor work eligible for installed hooks and stops delivery through that channel process. Claude's `session start` and `hook deliver` handlers supply the transcript path.

`doctor` reports the channel route and counts a channel as listening while the route is confirmed. If a previously confirmed process loses its transcript, `doctor` calls for a restart. `verify` reports the route as unavailable if it cannot read the registry or a channel record and has no readable confirmation.

`@agentmonitors/core` adds `scanClaudeTranscriptForChannelPush`, `isClaudeTranscriptPathForSession`, `isChannelDeliveryId`, and `CHANNEL_DELIVERY_ID_META_KEY` for matching Claude Code transcript evidence.
