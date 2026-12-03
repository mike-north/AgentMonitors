## 2026-12-03 — Validate spec history entry boundaries (004 §6)

Entry validation parses Markdown before comparing standalone and assembled history.
Assembly preserves one heading per entry, in order, and preserves rendered content,
including link destinations. Reference labels may be reused when the rendered entries
stay the same. Navigation checks use the parsed links and images, and the legacy index
check recognizes dated Markdown headings.
