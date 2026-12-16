---
name: rls-breach-hunter
description: Require reviewed evidence for row-level security policy changes.
disable-model-invocation: true
---

Tier C. Require human approval. Never auto-merge.
Review the intended tenant boundaries and the existing authorization test receipts.
Use only synthetic fixtures in an isolated development environment.
Stop on missing evidence, unexpected access or unclear ownership.
Record a sanitized failure code or receipt digest. Never log rows or credentials.
