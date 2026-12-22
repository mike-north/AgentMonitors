## 2026-12-22 — Monitor frontmatter is parsed only as YAML (001 §2)

The parser accepted other frontmatter languages through its dependency's defaults, including ones
that evaluate code. An opening line with any language other than `yaml` or `yml` is now rejected before the block is parsed.

Validated by `libs/core/src/parser/parse-monitor.test.ts`.
