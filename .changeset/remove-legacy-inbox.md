---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Remove the legacy `agentmonitors inbox` command and core inbox APIs. With the daemon running,
find your session ID with `agentmonitors session list`, then use
`agentmonitors events list --session <id> --unread` to review pending deliveries and
`agentmonitors events ack --session <id> --event-ids <ids>` to acknowledge selected events.

Core consumers can import `RuntimeDb` for the return type of `createDb`. On upgrade, rows written
through the former `InboxService` API stay in the database in `legacy_inbox_items`, including
their acknowledgement timestamps. Open the upgraded database in SQLite to read them:

```sql
SELECT * FROM legacy_inbox_items;
```

If a table, index, or view already uses the name `legacy_inbox_items`, the upgrade reports
the database path and each conflicting name and type. Rename a conflicting table or recreate
a conflicting index under a new name. For a view, recreate it under a new name, recreate any
views that reference it to use the new name, and drop the old definition in the same
transaction. Then reopen the database.
