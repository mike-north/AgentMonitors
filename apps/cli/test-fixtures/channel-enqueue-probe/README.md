# Channel enqueue probe

A stdio MCP server for checking which transcript evidence Claude Code writes
for a channel push with and without a registered listener. On Claude Code
2.1.335 the flagged session wrote a channel-origin user entry with the push's
delivery id, along with content-less enqueue and dequeue entries. The
unflagged session wrote no transcript. The channel uses the user entry to
confirm delivery ([006 §4.5.2](../../../../docs/specs/006-agent-integration.md)).

The recipe, with exact commands and expected results, is
[`docs/uat/channel-transport.md`, Part C](../../../../docs/uat/channel-transport.md#part-c--host-confirmation-of-a-channel-push-006-452-issue-535).
The probe is not used by any automated test.
