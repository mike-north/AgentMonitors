# Spec Changelog

Specification changes are recorded as individual Markdown files in [changelog/](./changelog/).
This index remains the stable link to that history.

To record a change, add one new file named `YYYY-MM-DD-descriptive-slug.md` in that directory.
Choose a distinct descriptive name; no shared file or sequence number needs editing. Start with:

    ## 2026-11-25 — Describe the contract change (004 §5) — Refs #669

    Explain the change and its validation. Include issue and section references in the
    heading when relevant; omit them when there are none. Subsections may use `###`.

Use a real calendar date and a nonempty title, and end the file with a newline.
The date and full title together must be unique. The heading records any referenced
issues and spec sections without adding references that were never specified.
Write links relative to the entry file, such as `../004-validation-testing.md`.
Fenced and indented code may contain literal heading examples. The opening heading
must be the only rendered level-two heading. [004 §6.0](./004-validation-testing.md#60-spec-history-files-current)
describes entry boundaries and the raw HTML forms allowed in entries.

Run `pnpm check:spec-changelog` to validate entries. Run `pnpm specs:changelog` to create
`docs/specs/changelog/HISTORY.generated.md`, then open that file locally. It concatenates
entry files byte for byte, newest date first, with equal dates ordered by filename.
The view lives beside its inputs, so every relative link has the same base. Validation
checks that each entry renders the same way in both views before writing the output.
The reserved generated filename is ignored by Git and excluded from entry validation.
Never edit or commit the generated view; change an entry file instead.
