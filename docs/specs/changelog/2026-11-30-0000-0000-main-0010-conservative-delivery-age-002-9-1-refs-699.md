## 2026-11-30 — Conservative delivery age (002 §9.1) — Refs #699

High-urgency delivery measures its window from the recorded observation time (the producing tick for a poll). It uses the end of the stored timestamp's second as its age origin, including for existing rows, so second-precision storage cannot make eligibility early relative to that recorded time. Hook state and diagnosis share the bound.

