# Google Chat Bot Connector — Architecture

Status: **Shipped `v0.1.0`** (Phases 0–5 verified; Stage 2 isolation, delivery, and card hardening applied).

## Core Design Principles

1. **Zero central server by default** — Google Chat Workspace Add-on → Cloud Pub/Sub pull subscription → single designated Orca desktop/host plugin worker.
2. **GA Add-on REST setup first, Console as fallback** — Use the GA `gsuiteaddons` v1 `GET/PATCH /v1/projects/{PROJECT_NUMBER}/chatAppConfig` REST API with the operator's in-memory `cloud-platform` token to detect collisions (`?view=FULL`), configure eligible new add-ons, and verify readback. Fall back to a byte-exact Console checklist for classic apps or denied reads.
3. **Separate Connections from Routes** —
   - **Connection**: 1 GCP project / 1 Chat App / 1 credential reference / 1 designated connector host / 1 Pub/Sub pull loop.
   - **Route**: `(connectionId, spaceName, allowedUserIds[]) -> (environment, botId, mode)`.
   - Teammates on an approved shared host need **0 Orca/cloud setup actions**. Adding a 2nd Space reuses the existing connection with zero GCP changes.
4. **Preflight before mutations & keyless evaluation** — Check `secrets.protection`, `gcloud` availability, billing, required IAM permissions, `iam.googleapis.com`, and org policies (`disableServiceAccountKeyCreation` / `disableServiceAccountCreation`) before mutating GCP. Never distribute raw SA private keys in pasteable bundles or Terraform state; keep profiles/Terraform credential-free.
5. **Explicit subscription ownership** — Never let two readers (e.g., `himmes` + Orca, or Doctor + listener, or two desktops) pull the same subscription. `himmes` imports start paused with explicit **Take over** vs **Coexist** (separate pull subscription with disjoint routes). Doctor is strictly passive (`:testIamPermissions` only, never `:pull`).
6. **Single-use challenge pairing & canonical owner identity** — Never enroll the first sender blindly. Issue an expiring random challenge code bound to `(connection, mode, targetBot, expectedUser?)`, accept only a fresh human message without running the bot, store canonical Google `users/<id>` (resolving owner status via verified owner IDs and normalized operator email across routes), verify `singleUserBotDm` for DMs, and require explicit local approval + a verified app reply before marking **Connected**.
7. **Token-free `preSendBoundary` turn isolation & flat DM vs threaded Space** —
   - Solo-owner prompts pass to Orca bots verbatim with zero `[gchat-turn:...]` or `Contract:` wrappers; shared Spaces and teammate messages append one compact trailing attribution line (`— Name (role · where)`).
   - Turns serialize both by intake conversation key and per Orca bot session (`${environment}:${botId}:${chatId}`), capture a verified `preSendBoundary` (entry count + up to 8 trailing entry fingerprints, failing closed when unverified), persist accepted `requestId` and `s.threads` binding before waiting, and support atomic DM `/new` resets.
   - 1:1 DMs post flat in the main stream (`flat: true`, no `thread` / `messageReplyOption`) while maintaining one continuous Orca chat per `(space, user, generation)`. Group Spaces stay strictly threaded (`REPLY_MESSAGE_OR_FAIL`).
8. **Tunnel-free Paired Item Outbox (no loopback MCP)** — Local and paired remote bots post proactively via bot-authored comments on Orca Bot items containing a fenced `orca-gchat-outbox-v1` block (`post_thread` and `ask_card`), polled with paginated `orca bot item list` / `show --after <eventId> --environment <host>`. Actor identity, `item.chatId`, live route membership, thread parent Space, and cross-route binding isolation are strictly enforced before every write, with collision-free SHA-256 card and request IDs.
9. **Honest interactive `cardsV2` lifecycle** — Normalize button clicks via `chat.user` (not `message.sender`, which is `BOT`). Render multi-decision items as radio/checkbox groups + single submit button without preselecting recommendations. Mirror native `needs_you` items read-only (**Answer in Orca**, preserving plain-text questions when `decisions` is empty) only when `item.chatId` uniquely maps to one live destination, reconcile Desktop resolutions strictly against `data.answers === card.questionEventId` with retryable patches, invalidate stale cards on route mutations, and restore interactive controls on definite send refusal.
10. **Progressive 1-screen Setup UI & resilient background jobs** — Show one guided setup screen when unconfigured and a clean status dashboard once live. Run provisioning and pairing as persistent worker jobs. Use grapheme-safe/fence-safe 32,000-byte chunking, pace every Google Chat write attempt (including 429 retries) to ≤1/sec per Space, maintain a bounded durable dedup journal (`A, B, A` safe) with resumable partial chunk delivery, and support plain-text `new chat` alongside `/new`.

## Verification Status (Phases 0–5)

- [x] **Phase 0**: Offline `plugin validate`, `plugin inspect`, `plugin test`, `plugin check`, consent fingerprint capture, packaged Node built-in runtime probe, and minimal-PATH bot bridge verified.
- [x] **Phase 1–2**: Google Chat REST transport, Pub/Sub pull loop, dialect-aware Markdown formatter, 32,000-byte grapheme/fence-safe chunker, single-consumer turn engine, durable dedup/recovery, and passive 5-point Doctor verified.
- [x] **Phase 3**: Tunnel-free Paired Item Outbox (`post_thread`, `ask_card`) and bi-directional read-only `needs_you` mirroring/reconciliation verified.
- [x] **Phase 4**: GA `gsuiteaddons` v1 preflight/provisioning, OS-keyring SA key + keyless impersonation fallback, `ORCA-XXXX` challenge pairing, and paused `himmes` migration gate verified.
- [x] **Phase 5**: Live end-to-end DM + Space pairing, clean verbatim owner prompts, flat DM replies, threaded Space replies, and passive 5/5 Doctor verified on a paired remote Orca host.
