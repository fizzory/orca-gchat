# Contributing to `orca-gchat`

Thank you for helping maintain the Google Chat Bot Connector plugin for Orca. Read [AGENTS.md](AGENTS.md) first for the module map and non-negotiable invariants.

## Prerequisites

- **Orca CLI** `>= 1.4.276` (with desktop app running for `dev`, `shot`, or live checks)
- **Node.js** `>= 22` (or Orca's bundled Node runtime)
- **Microsoft APM** `>= 1.0.0` *(optional — only needed to sync workspace agent primitives)*

## Safe Local Development Loop

Never run the development build (`local.gchat-bot-connector`) and an installed build (`fizzory.gchat-bot-connector`) against the same Cloud Pub/Sub subscription at the same time.

1. Record the starting state of **both** copies with `orca plugin list --json`: whether `fizzory.gchat-bot-connector` is `enabled`, `disabled`, or `absent`, and whether `local.gchat-bot-connector` is `running`, `pending`, or `absent`.
2. If setting up dev mode for the first time, export a credential-free Setup Profile from the running installed plugin's panel (outside this repository) before disabling it. Note that importing a Setup Profile keeps `authMode` and starts paused with **no credentials and no routes** (`sa-key` needs an explicit auth choice because a fresh dev copy has no key in `secrets:own`; `keyless` requires an authorized signed-in `gcloud` account with `roles/iam.serviceAccountTokenCreator` and `roles/serviceusage.serviceUsageConsumer`). Verify sign-in readiness before interrupting the live bot.
3. Get the user's OK before disabling the live bot and agree on cleanup before swapping (including unloading dev if this session loads it or activates a previously `pending` dev folder), then swap (skip `disable` if it started disabled or absent):
   ```sh
   orca plugin disable fizzory.gchat-bot-connector --json
   orca plugin dev load . --json
   # or stream logs, reloads, and checks in a background terminal:
   orca plugin dev watch . --check --json
   ```
   Saves reload automatically; `orca plugin dev reload .` is only for a missed save or changed commands/shortcuts.
4. Before pairing, run the passive 5-point Health Check (**Check connection** in the panel, or `orca plugin dev request local.gchat-bot-connector ui.runCheck --json`) and confirm `auth` and `pubsub` both pass. Warn before pairing against a live subscription: pairing starts pulling immediately and acknowledges unrelated messages without delivering them.
5. When finished (or after a cancel, refusal, or error), stop any `dev watch` first, check `orca plugin list --json`, unload dev **only** if this session loaded it, activated a previously `pending` dev folder, or explicitly swapped away from an already-running dev copy (preserving an already-active `running` dev session when no swap occurred), confirm via `orca plugin list --json` that it is gone (or still `pending` if it started `pending` and was never approved), and then re-enable `fizzory.gchat-bot-connector` **only** if this session disabled it. After unloading a dev folder that started `pending`, do not load it again — Orca remembers its approval, so it would start immediately beside the installed plugin:
   ```sh
   orca plugin dev unload . --json   # if loaded, activated from pending, or swapped out by this session
   orca plugin list --json           # confirm it is gone (or still pending if unchanged) before restoring installed
   orca plugin enable fizzory.gchat-bot-connector --json   # only if step 3 disabled it
   ```
   On exit code `3`, check `error.code`: for `approval_required`, inspect the listed access grants and pass `--approve <fingerprint>` only after confirming; for `approval_stale`, never retry the old fingerprint — review the newly listed access first.

## Testing, UI Scenarios & Screenshots

Run the full offline verification suite before opening a PR:

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
```

- **Unit tests**: add tests beside the modified module (`*.test.ts`). Tests run via `orca plugin test . --json`.
- **UI scenarios**: deterministic panel states live in `src/scenarios.ts`, are loaded via `ui.loadScenario`, and are covered by `src/panel.test.ts` and `src/panel-view.test.ts`. Add or update scenarios when changing panel layout or states.
- **Visual check**: capture a panel screenshot against a scenario without touching live data:
  ```sh
  orca plugin shot . --scenario connected --theme dark --json
  ```

## Privacy & Security Checklist (Public Repo)

Before committing or opening a PR:

- Use synthetic fixtures only (`@example.com`, `example-gchat-project`, `123456789012`, `OpsBot`, `remote-ops-host`).
- Never commit real GCP project IDs/numbers, Space/user IDs, emails, internal hostnames, private keys, access tokens, Terraform state, or `orca-gchat-*.json` setup profiles.
- Verify there are **zero symlinks** in the repository (`orca plugin validate` misses symlinks, while `inspect` and installs reject them):
  ```sh
  find . -not -path './.git/*' -type l
  ```
- Keep `orca-plugin.json`'s `id` as `"gchat-bot-connector"` and leave `publisher` omitted. Flag any new capability, command, shortcut, panel, execution-level increase, or repository change explicitly because it requires user re-approval.
- Keep `src/` on Node.js built-ins plus Orca's own `orca`, `orca/worker`, and `orca/testing` modules only (zero external npm runtime dependencies).

## Release Workflow

1. Bump `"version"` in `orca-plugin.json` (semver) before running the gates so checks test what will ship.
2. Review already-staged paths (`git diff --cached --name-status`) and stage only reviewed paths explicitly (`git add <paths>` — avoid `git add -A`).
3. Confirm tested files equal staged files (`git diff --name-status` and `git ls-files --others --exclude-standard` both empty), run the zero-symlink check, all five privacy scans (working folder and `--cached` copies), the full offline suite, and (if `apm.yml` exists) `apm audit --ci --no-policy`, then re-check parity before committing on `main`.
4. Generate the catalog release entry from committed `HEAD` **before** tagging or pushing (require `result.note` strictly absent without exception and `entry.version` matching):
   ```sh
   orca plugin release-entry . --json
   ```
5. Create an annotated tag and push atomically:
   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push --atomic origin main vX.Y.Z
   ```
   Verify `git rev-parse HEAD` matches both refs returned by `git ls-remote origin refs/heads/main "refs/tags/vX.Y.Z^{}"` (use the `^{}` dereferenced commit).
6. Verify remote installation (`dev unload` first if loaded; check `source.ref` in `plugins/plugins.lock.json` for a commit pin before recommending `orca plugin update`; never run `orca plugin uninstall` to test or roll back, because it deletes saved data):
   ```sh
   orca plugin install fizzory/orca-gchat@vX.Y.Z --json
   ```
   Or update an existing install with `orca plugin update fizzory.gchat-bot-connector --json`.

## Workspace Agent Primitives (APM)

Shared skills, slash prompts, and Kiro steering live under `.apm/packages/` and `apm.yml`. Never hand-edit generated folders (`.claude/`, `.agents/`, `.kiro/`, `apm_modules/`). See [.apm/README.md](.apm/README.md) for the sync, audit, and patch-recovery workflow.
