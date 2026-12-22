## 2026-12-22 — `events list --scope` keeps `=` in values (005 §11.1) — Refs #889

Each `--scope` entry is split at its first `=`, so a URL query string or a `--flag=value` command
matches instead of being truncated.
