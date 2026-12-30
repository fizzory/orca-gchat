# Google Chat Bot Connector for Orca

An Orca v2 `trusted-worker` + `ui: "html"` plugin that connects local and paired remote Orca bots to Google Chat Spaces and 1:1 Direct Messages over Cloud Pub/Sub pull.

## Features
- **Zero external runtime dependencies**: Node built-ins only (`node:crypto`, `fetch`, `node:child_process`, `node:fs`, `Intl.Segmenter`).
- **Low-friction cloud setup**: Fail-closed preflight collision guard (`gsuiteaddons` v1 `chatAppConfig`), effective org-policy evaluation, automatic GA app configuration (with Cloud Console fallback for classic Chat apps), dual runtime auth (OS-keyring SA key default + automatic keyless impersonation fallback), and single-use `ORCA-XXXX` challenge pairing with verified replies. Requires a Google Workspace Business or Enterprise account.
- **Native Orca UX**: Single-view bot-focused `ui: "html"` panel styled with Orca `--orca-*` tokens, inline Undo, passive 5-point **Check connection** health checks, and paused `himmes` migration gate.
- **Reliable messaging**: Dialect-aware Markdown formatter, fixed 32,000-byte grapheme-safe/fence-safe chunker, per-Space write pacing, durable dedup + crash recovery, and token-free reply isolation via verified pre-send boundaries.
- **Tunnel-free proactive posts**: Paired Item Outbox (`orca-gchat-outbox-v1`) + bi-directional read-only `needs_you` mirroring.

See [docs/setup-google-chat.md](docs/setup-google-chat.md) for prerequisites, least-privilege IAM roles, installation, provisioning, and migration instructions.

## Install

```sh
orca plugin install fizzory/orca-gchat --json
```

Contributors testing from a local clone can run `orca plugin dev load . --json` or `orca plugin install . --json`. Run `orca plugin release-entry . --json` to generate a catalog release entry from committed `HEAD`.

## Develop & Verify

```sh
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev reload . --json
```

## Documentation & Contributing

- [docs/setup-google-chat.md](docs/setup-google-chat.md) — installation, prerequisites, IAM roles, GCP provisioning, migration, and paired item outbox usage
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — architecture and core design principles
- [CONTRIBUTING.md](CONTRIBUTING.md) — safe local dev loop, testing, privacy rules, and release workflow
- [AGENTS.md](AGENTS.md) — module map, invariants, and verification rules for coding agents
- [.apm/README.md](.apm/README.md) — workspace Microsoft APM workflow across Claude Code, Codex, Kiro, and Antigravity
