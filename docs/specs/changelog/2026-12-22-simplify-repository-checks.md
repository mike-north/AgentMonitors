## 2026-12-22 — Simplify repository script checks (004 §2.10, §6)

The changelog tests no longer compare every entry from before the split with two stored copies of
the old file. That comparison proved the one-time migration, which is complete, and it also blocked
corrections to old entries. Review and git history now guard old entries against loss. Assembly, ordering, link and merge checks are unchanged. CI runs
`test:scripts` once, in the required script-tests job, instead of again in the publish dry-run job.
