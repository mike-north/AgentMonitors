## 2026-12-21 — Preserve LF in published executables (004 §2.7)

Each tracked executable declared by a publishable workspace package has its own exact-path `text eol=lf` rule. The rule applies to that executable alone. Validation checks every byte of each indexed executable and each generated executable present on disk for carriage returns. Missing build outputs appear as named skips. Release collateral validation requires every declared entry point to be present in the package archive.
