## 2026-12-03 — Validate spec history entry boundaries (004 §6)

Entry validation rejects unclosed code fences, empty ATX closing sequences as titles,
and detected reference labels shared between entries. Bracketed labels cannot rely on
definitions in another entry. Navigation checks include list
continuation lines, and contributor guidance directs changes to individual entry files.
