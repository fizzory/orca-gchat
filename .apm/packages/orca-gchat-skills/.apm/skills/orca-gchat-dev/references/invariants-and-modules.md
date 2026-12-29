# Module Map, Invariants & Debugging Reference

`AGENTS.md` has the short version of this map. This file adds the detail you need while editing. If the two disagree, trust the code and tell the user what is out of date. Correct a document only when that is part of your current task.

## Module Map

| Area | Files | Notes |
| --- | --- | --- |
| Manifest | `orca-plugin.json` | v2, `id: "gchat-bot-connector"`, omitted `publisher`, `engines.orca: ">=1.4.276"`, 4 capabilities (`storage:own`, `secrets:own`, `settings:own`, `notifications:show`). |
| Worker | `src/worker.ts` | `export default function activate(orca)`, `orca.panels.handle` RPC handlers, live runtime lifecycle, status bar, commands. Resumes the listener on start if it was running before. |
| Panel UI | `src/panel.tsx`, `src/protocol.ts`, `src/scenarios.ts`, `src/panel.check.ts` | `ui: "components"` panel, shared types, 11 deterministic offline scenarios. |
| Core | `src/core/store.ts`, `engine.ts`, `outbox.ts`, `doctor.ts` | Durable state & dedup journal, single-consumer turn engine, paired item outbox (`orca-gchat-outbox-v1`) + `needs_you` mirroring, passive 5-point Doctor. |
| Google Chat | `src/gchat/auth.ts`, `pubsub.ts`, `transport.ts`, `events.ts`, `markdown.ts`, `chunker.ts`, `cards.ts` | SA key JWT + keyless IAM impersonation, pull/ack loop, paced REST client, actor normalization, dialect formatter, 32,000-byte grapheme/fence-safe chunker, `cardsV2` builders. |
| Orca Bridge | `src/orca/bridge.ts` | Minimal-PATH CLI calls, verbatim solo-owner prompts, verified `preSendBoundary`, paginated `showBotItem`. |
| Setup | `src/setup/gcloud.ts`, `pairing.ts`, `bundle.ts` | GA `gsuiteaddons` v1 preflight/provisioning, `ORCA-XXXX` single-use challenge, credential-free Setup Profile & paused `himmes` `[chat]` TOML importer. |
| Infra & Scripts | `infra/terraform/*.tf`, `scripts/provision-gchat.sh` | Zero `google_service_account_key` resources; outputs credential-free Setup Profile JSON. |

## Hard Invariants Checklist

- **Imports**: Node.js built-ins plus Orca's own `orca`, `orca/worker`, and `orca/testing`; zero npm packages. Panels may import only `orca`, `orca/*`, and relative files.
- **Symlinks**: zero symlinks anywhere outside `.git/` (`CLAUDE.md` is a regular file containing `@AGENTS.md`).
- **Manifest**: `id === "gchat-bot-connector"` (no `orca-` prefix), `publisher` omitted; added capabilities, commands, shortcuts, or panels explicitly approved.
- **Pub/Sub ownership**: one pull consumer per subscription; `doctor.ts` is passive (`:testIamPermissions` only).
- **DM vs Space delivery**: 1:1 DMs post flat (`flat: true`, no `thread` or `messageReplyOption`); Spaces stay strictly threaded (`REPLY_MESSAGE_OR_FAIL`).
- **Turn isolation**: solo-owner prompts sent verbatim; shared Spaces / teammates get one compact trailing attribution line; pre-send boundary must be verified (`unverified === true` fails closed).
- **Concurrency**: serialize turns by intake conversation key and Orca bot session (`${environment ?? 'local'}:${botId}:${chatId}`); keep DM `/new` resets atomic.
- **Write pacing**: pace every Google Chat write attempt (including 429 retries) to ≤1/sec per Space.
- **Chunking**: fixed 32,000-byte limit, grapheme-safe and code-fence-safe; persist chunk progress safely across retries.
- **Request & card IDs**: ≤64 characters and identical on every retry, or Google Chat posts duplicates. Outbox and `needs_you` IDs are SHA-256 derived (`src/core/outbox.ts`); turn placeholder and chunk IDs (`ph-…`, `ch-…`) reuse the turn token saved in the journal (`src/core/engine.ts`).
- **Identity & allow-list**: enforce canonical `users/<id>` allow-lists; take click actors from `chat.user` or, in classic events, the top-level `user`, never from `message.sender`.
- **Outbox security**: require `actor.kind === 'bot'`, matching `item.chatId` when set, live paired `spaceName`, same-Space parent thread, and no cross-route session rebinding.
- **Mirroring**: native `needs_you` items stay read-only (`Answer in Orca`), preserve plain-text questions when `decisions` is empty, match resolutions strictly by `data.answers === card.questionEventId`, and invalidate stale cards on route mutations.
- **Secret hygiene**: never log, print, or export private keys, SA key JSON, or access tokens.

## Debugging & Targeted Tests

| Symptom / Subsystem | Start Reading | Test File |
| --- | --- | --- |
| Turn stuck, wrong reply, DM `/new` race, partial chunks | `src/core/engine.ts`, `src/core/store.ts` | `src/core/core.test.ts` |
| Health Check wrong or not passive | `src/core/doctor.ts` | `src/core/core.test.ts` |
| Outbox ignored, cross-chat thread leak, `needs_you` mismatch | `src/core/outbox.ts`, `src/gchat/cards.ts` | `src/core/outbox.test.ts` |
| Auth failure, pull or ack errors, 429 bursts, click actor, flat DM vs threaded Space, chunk split | `src/gchat/auth.ts`, `pubsub.ts`, `transport.ts`, `events.ts`, `chunker.ts`, `markdown.ts`, `cards.ts` | `src/gchat/gchat.test.ts` |
| Prompt wrapper, `preSendBoundary` mismatch, `showBotItem` pagination | `src/orca/bridge.ts` | `src/orca/bridge.test.ts` |
| Panel render error, missing text, scenario drift | `src/panel.tsx`, `src/scenarios.ts`, `src/panel.check.ts` | `src/panel.test.tsx` |
| Preflight collision, keyless fallback, pairing rejection, TOML import | `src/setup/gcloud.ts`, `pairing.ts`, `bundle.ts` | `src/setup/setup.test.ts` |
| Owner propagation, route invalidation, RPC handler regression | `src/worker.ts` | `src/worker.test.ts` |

- `orca plugin test . --json` runs all 7 test files in a few seconds. Always pass `.`: a subfolder such as `src/core` fails because its imports leave that folder.
- Nothing in the offline suite type-checks. `npx -y -p typescript@5 tsc --noEmit -p .` does, but `main` already reports errors, mostly missing Node typings. Look only for errors your change adds.
