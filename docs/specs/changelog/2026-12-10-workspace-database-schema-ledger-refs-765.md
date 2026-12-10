## 2026-12-10 — Workspace database schema ledger (002 §3.2, 004 §2, Refs #765)

Workspace databases record their schema version and commit each numbered migration with its ledger
advance. The first migration establishes the baseline for released databases. Opening a database
from a newer release reports the version mismatch.
