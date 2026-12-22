---
'@agentmonitors/cli': patch
'@agentmonitors/source-file-fingerprint': minor
---

`validate`, `scan` and `doctor` no longer report success for monitors that cannot work: `scan` lists
everything `validate` rejects, `validate` accepts a single monitor folder, and a file-fingerprint
monitor matching no files is warned about. `init <name>`, `validate`, `scan` and `daemon once` say
when monitoring is not enabled for the project. The file-fingerprint source exports
`hasFileFingerprintMatches`.
