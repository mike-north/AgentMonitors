## 2026-11-25 — Assemble specification history without modifying entry text (004 §6.0) — Refs #669

The generated history now lives beside the entry files as the ignored
`HISTORY.generated.md`. Assembly concatenates the stored bytes without parsing or
rewriting link syntax, HTML, reference definitions, or code examples. Their relative
directory base stays unchanged. Validation excludes the reserved output filename
and permits literal entry headings inside fenced or indented code. Tests retain the
one-time migrated link prefixes while requiring every other historical byte to match.

