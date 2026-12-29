---
inclusion: always
---

# orca-gchat Project Guardrails

Read `AGENTS.md` at the repository root for the full module map, architecture summary, and verification commands.

## Key Constraints

- **Zero external npm runtime dependencies**: `src/` uses Node.js built-ins plus Orca's own `orca`, `orca/worker`, and `orca/testing` modules only.
- **Zero symlinks in the Git tree**: `orca plugin inspect` and installs reject symlinks (even though `validate` misses them). Keep `CLAUDE.md` as a regular file containing `@AGENTS.md`.
- **Manifest hygiene**: Keep `orca-plugin.json` `id` as `"gchat-bot-connector"` (never prefix with `orca-`) and leave `publisher` omitted. Flag added capabilities, commands, shortcuts, panels, higher `execution`, or repository changes explicitly because they require user re-approval.
- **Single Pub/Sub consumer & passive Doctor**: Never run dev `local.gchat-bot-connector` and installed `fizzory.gchat-bot-connector` against the same Pub/Sub subscription concurrently. Keep `src/core/doctor.ts` strictly passive (`:testIamPermissions` only, never `:pull`).
- **Messaging & security invariants**: Flat 1:1 DMs vs threaded Spaces (`REPLY_MESSAGE_OR_FAIL`), verbatim solo-owner prompts, verified `preSendBoundary` (fail closed when `unverified`), canonical `users/<id>` allow-lists (`chat.user` or classic top-level `user` for button clicks, never `message.sender`), ≤64-char idempotent IDs (SHA-256 for outbox/`needs_you` in `src/core/outbox.ts`, saved turn tokens for `ph-…`/`ch-…` in `src/core/engine.ts`), per-Space ≤1/sec write pacing including retries, and strict `orca-gchat-outbox-v1` actor/route authorization.
- **Public-repo privacy**: Synthetic fixtures only (`@example.com`, `example-gchat-project`, `123456789012`, `OpsBot`, `remote-ops-host`). Never commit keys, tokens, `.tfstate`, or `orca-gchat-*.json` setup profiles.
- **Workspace APM**: Edit canonical sources under `.apm/packages/` and `apm.yml` only — never hand-edit generated folders (`.claude/`, `.agents/`, `.kiro/`, `apm_modules/`). Run `apm install && apm audit --ci --no-policy` after APM changes.
- **Verify changes**: Run `orca plugin types . --json`, `validate`, `inspect`, `test`, and `check` before finishing code changes.
