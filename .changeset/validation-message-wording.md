---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Monitor validation messages now name fields by their YAML path, echo short offending values, suggest a fix for type mismatches, and report YAML syntax errors with file, line, column and reason. `validate` also lists each invalid monitor's file path.
