## 2026-11-30 — Coalesced reminder sizing uses rendered footers (006 §5.5) — Refs #719

Hook and channel reservation sizing measure each renderer's full reminder footer, including its
action instructions, for both the preview and the reserved claim. Boundary tests in
`delivery-text.integration.test.ts` verify that every reserved event block is rendered and that the
omitted event remains unclaimed and pending.

