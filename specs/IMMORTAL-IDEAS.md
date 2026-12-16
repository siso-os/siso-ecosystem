# Bedrock regression ledger

Reviewed 2026-12-10.

- A scanner configuration failure with empty output was treated as zero findings. -> check: SCAR-1
- An upgrade classified locally modified bytes as unchanged. -> check: SCAR-2
- Checking a consumer depended on a binary under its own node_modules. -> check: SCAR-3
- Uppercase amendment suffix violated the lowercase ADR filename contract. -> check: SCAR-4
