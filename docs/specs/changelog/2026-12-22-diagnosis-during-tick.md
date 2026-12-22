## 2026-12-22 — Diagnosis tolerates an overlapping tick (002 §10.7)

- `doctor` reads every notify row before it waits for a definition, so a tick in the same daemon can
  write meanwhile. An open query made those writes fail.
- A tick that takes over a monitor's admission while `doctor` or `monitor explain` reads its
  definition no longer turns a valid definition into `definition-rejected`.

Validated by the overlapping-tick cases in `libs/core/src/runtime/held-notify-report.test.ts`.
