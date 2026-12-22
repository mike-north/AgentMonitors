---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Security: parse monitor frontmatter only as YAML. A monitor file whose opening line names another language, including JSON, is rejected instead of being evaluated. Upgrade before opening sessions in repositories you don't trust.
