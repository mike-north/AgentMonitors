## 2026-11-29 — Malformed-row diagnostics preserve independent history and projection operations (002 §3, §5 and §7, 005 §11)

Event history returns row-level tag diagnostics after applying scope and baseline filters. Bulk
acknowledgement uses persisted projections, and reservation commits retain their selected endpoints.
Explain keeps history beside an unreadable notify state. When the definition is missing or
rejected, the fallback includes projections of workspace-local and workspace-agnostic events.
Tick and watcher startup isolate late notify read failures to their affected monitors.

