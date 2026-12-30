# AGENTS.md — orca-gchat

Engineering guide for AI coding agents and maintainers working in `fizzory/orca-gchat`.

## Overview

`orca-gchat` is an Orca manifest v2 `trusted-worker` + `ui: "html"` plugin (`id: "gchat-bot-connector"`) that connects local and paired remote Orca bots to Google Chat Spaces and 1:1 Direct Messages over Cloud Pub/Sub pull.

- **Zero external npm runtime dependencies**: Node.js built-ins plus Orca's own `orca`, `orca/worker`, and `orca/testing` modules only (zero external npm packages).
- **Minimum Orca version**: `>=1.4.276`.
- **Single-source identity**: `id` is `"gchat-bot-connector"` and `publisher` is intentionally omitted so Orca derives the publisher from the Git remote (`fizzory` → `fizzory.gchat-bot-connector`).

## Repository Layout & Module Map

| Path | Responsibility |
| --- | --- |
| `orca-plugin.json` | v2 manifest: 4 capabilities (`storage:own`, `secrets:own`, `settings:own`, `notifications:show`), 1 panel (`gchat`, `ui: "html"`), 3 commands, 1 status bar item. |
| `src/worker.ts` | Worker activation (`export default function activate(orca)`), `orca.panels.handle` RPC handlers, live runtime lifecycle, commands, status bar updates. |
| `src/panel.ts` | `ui: "html"` sidebar panel (setup steps, pairing, connected bot-focused workspace, Connection settings dialog, diagnostics, migration gate). |
| `src/panel-view.ts` | Pure panel view-model selectors and formatting helpers. |
| `src/panel-styles.ts` | Scoped CSS styles built on Orca `--orca-*` theme tokens. |
| `src/protocol.ts` | Shared snapshot, route, health check, job, and RPC request/response types. |
| `src/scenarios.ts` | 11 deterministic offline UI scenario snapshots loaded via `ui.loadScenario` (synthetic fixtures only). |
| `src/core/store.ts` | Durable state storage, bounded dedup journal, route/thread bindings, pending cards, outbox watermarks. |
| `src/core/engine.ts` | Single-consumer turn engine, per-session serialization, flat DM vs threaded Space delivery, `/new` and `new chat` resets, chunk recovery, and turn placeholder/chunk IDs (`ph-…`, `ch-…`) reusing saved turn tokens. |
| `src/core/outbox.ts` | Tunnel-free paired item outbox (`orca-gchat-outbox-v1`), SHA-256 ≤64-char card/request IDs for outbox and `needs_you` items, and read-only `needs_you` mirroring/reconciliation. |
| `src/core/doctor.ts` | Strictly passive 5-point health check (`orca`, `auth`, `pubsub`, `loop`, `membership`). |
| `src/gchat/auth.ts` | Service account key JWT signing (OS keyring) and keyless IAM impersonation (`generateAccessToken`). |
| `src/gchat/pubsub.ts` | Cloud Pub/Sub pull/ack loop and subscription path validation. |
| `src/gchat/transport.ts` | Google Chat REST client with per-Space write pacing (≤1/sec including retries) and `flat` DM posting. |
| `src/gchat/events.ts` | Event and `cardsV2` click normalization (normalizes actors via `chat.user` for add-on events or top-level `user` for classic `CARD_CLICKED`, never `message.sender`). |
| `src/gchat/markdown.ts` | Dialect-aware Markdown formatter (`MARKUP_SYNTAX_MARKDOWN` vs `MARKUP_SYNTAX_CHAT`). |
| `src/gchat/chunker.ts` | 32,000-byte grapheme-safe and code-fence-safe message chunker. |
| `src/gchat/cards.ts` | `cardsV2` interactive approval and read-only `needs_you` card builders. |
| `src/orca/bridge.ts` | Orca CLI bot bridge, verbatim solo-owner prompts, token-free `preSendBoundary` turn isolation, paginated `showBotItem`. |
| `src/orca/avatars.ts` | Best-effort runtime local bot avatar reader and deterministic remote monogram fallbacks. |
| `src/setup/gcloud.ts` | GA `gsuiteaddons` v1 fail-closed preflight collision guard, effective org-policy checks, and provisioning flow. |
| `src/setup/pairing.ts` | Single-use `ORCA-XXXX` challenge pairing and verified reply gate. |
| `src/setup/bundle.ts` | Credential-free Setup Profile export/import and paused `himmes` `[chat]` TOML importer. |
| `infra/terraform/` | Infrastructure-only Terraform (explicit `gsuiteaddons` service identity via `google-beta`, non-expiring subscription, optional classic Chat publisher, `serviceUsageConsumer` grant, no `google_service_account_key` resources). |
| `scripts/provision-gchat.sh` | Admin CLI provisioning script (`--operator`, `--classic-publisher`, stdin `curl -K -` auth, safe JSON encoding, Console fallback checklist) outputting a credential-free Setup Profile. |
| `docs/` | `ARCHITECTURE.md` and `setup-google-chat.md`. |

Tests sit beside source files (`src/core/core.test.ts`, `src/core/outbox.test.ts`, `src/gchat/gchat.test.ts`, `src/orca/avatars.test.ts`, `src/orca/bridge.test.ts`, `src/panel-view.test.ts`, `src/panel.test.ts`, `src/setup/setup.test.ts`, `src/worker.test.ts`).

## Non-Negotiable Invariants

1. **Zero external npm runtime dependencies** — keep runtime code on Node.js built-ins plus Orca's own `orca`, `orca/worker`, and `orca/testing` modules only.
2. **Zero symlinks in the Git tree** — `orca plugin inspect` and installs refuse symlinks (`symlink not allowed in plugin content`), though `validate` misses them. `CLAUDE.md` is intentionally a regular file containing `@AGENTS.md`.
3. **Manifest hygiene** — keep `id: "gchat-bot-connector"` (never prefix with `orca-`, which Orca reserves for the official catalog) and leave `publisher` omitted. Do not add capabilities unless strictly required, as capability changes trigger user re-consent.
4. **Single Pub/Sub consumer** — never run dev `local.gchat-bot-connector` and installed `fizzory.gchat-bot-connector` against the same subscription concurrently. Keep `doctor.ts` strictly passive (`:testIamPermissions` only, never `:pull`).
5. **Messaging & security invariants**:
   - 1:1 DMs post flat (`flat: true`, no `thread` or `messageReplyOption`); group Spaces stay strictly threaded (`REPLY_MESSAGE_OR_FAIL`).
   - Solo-owner prompts pass verbatim without wrapper tokens; shared Spaces and teammate messages append one compact trailing attribution line.
   - Capture a verified `preSendBoundary` before sending; fail closed when `unverified === true`.
   - Enforce canonical `users/<id>` allow-lists on inbound messages and button clicks (actor normalized from `chat.user` or classic top-level `user`, never `message.sender`).
   - Keep card and request IDs ≤64 characters and idempotent across retries: outbox and `needs_you` IDs are SHA-256 derived (`src/core/outbox.ts`), while turn placeholder/chunk IDs (`ph-…`, `ch-…`) reuse saved turn tokens (`src/core/engine.ts`).
   - Enforce strict outbox authorization: `actor.kind === 'bot'`, matching `item.chatId` when set, live paired `spaceName`, and no cross-route session rebinding.
   - Pace every Google Chat write attempt (including 429 retries) to ≤1/sec per Space.
   - Never log, export, or commit private keys, service account JSON, or access tokens.
6. **Public-repo privacy** — keep all fixtures, docs, and examples synthetic (`@example.com`, `example-gchat-project`, `123456789012`, `OpsBot`, `remote-ops-host`). Run the privacy and symlink gates before every commit or release.

## Standard Verification Commands

Run from the repository root:

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
orca plugin release-entry . --json   # committed HEAD only
```

Zero-symlink check:

```sh
find . -not -path './.git/*' -type l
```

Expected: empty output.

## Workspace APM Rules

This repository manages shared developer agent primitives with [Microsoft APM](https://microsoft.github.io/apm/) across Claude Code, Codex, Kiro, and Antigravity.

- **Canonical sources**: edit only `apm.yml` and files under `.apm/packages/`.
- **Generated outputs (gitignored — never hand-edit)**: `.claude/skills/`, `.claude/commands/`, `.agents/skills/`, `.kiro/skills/`, `.kiro/prompts/`, `.kiro/steering/`, and `apm_modules/`.
- **Sync & audit**: after editing `.apm/packages/` or `apm.yml`, run:
  ```sh
  apm install && apm audit --ci --no-policy
  ```
  Commit canonical sources under `.apm/packages/`, `apm.yml`, and `apm.lock.yaml`.
- **Skill edits**: validate skill changes through native skill-creator verification before folding into `.apm/packages/orca-gchat-skills/`. See [.apm/README.md](.apm/README.md).
