---
description: Prepare, audit, tag, publish, and verify a semver release of orca-gchat, following the orca-gchat-release skill and its release-checklist.md reference.
allowed-tools: Bash, Read, Edit, Glob, Grep
---

# Release `orca-gchat`

Follow the `orca-gchat-release` skill (and its `references/release-checklist.md` reference) as the single source of truth to publish a verified semver release of `fizzory/orca-gchat` from the repository root.

## User Input

```text
$ARGUMENTS
```

- `<X.Y.Z>`: target semver version to release (e.g. `0.2.0`).
- `--dry-run`: run all audits and gates without editing `orca-plugin.json`, committing, tagging, or pushing.
- If `$ARGUMENTS` is empty, inspect `orca-plugin.json` and `git tag --list` and ask the user for the target version (or confirm `--dry-run`).

## Safety Rules

- **Never** commit, tag, push, or mutate remote refs without explicit user confirmation after all gates pass (the initial release request alone does not count as confirmation).
- **Published tags are permanent**: never move, delete, or force-push `vX.Y.Z`. Fix a bad release with `vX.Y.(Z+1)`.
- **Protect plugin identity**: keep `orca-plugin.json` `id` as `"gchat-bot-connector"` (never prefix with `orca-`) and leave `publisher` omitted.
- **Single Pub/Sub consumer**: unload `local.gchat-bot-connector` before installing, updating, or enabling `fizzory.gchat-bot-connector`.
- **Never run `orca plugin uninstall`** to test a release or roll back (it deletes saved plugin data).

## Workflow

1. **Prepare & inspect**:
   - Run `git fetch origin`, `git status -sb`, `git diff --cached --name-status`, `git tag --list "v<X.Y.Z>"`, and `git ls-remote --tags origin "refs/tags/v<X.Y.Z>"`. Confirm you are on `main`, not behind `origin/main`, `<X.Y.Z>` is strict semver, and the tag exists neither locally nor remotely.
   - Review what is already staged (`git diff --cached --name-status`) before adding anything, because the commit publishes all of it. Ask the user about any unexpected staged path, and unstage it only with their OK.
   - Set `"version": "<X.Y.Z>"` in `orca-plugin.json` before running the gates (skip in `--dry-run` unless validating a staged bump).
   - Diff the full manifest against the previous tag (`git diff "$(git describe --tags --abbrev=0)" -- orca-plugin.json`). Added capabilities, commands, shortcuts, or panels, a higher `execution` level, or a repository change all require users to re-approve on update.
   - Stage only reviewed paths explicitly (`git add <paths>` — never `git add -A`). Leave no unstaged modifications or untracked leftovers.

2. **Mandatory gates** (all must pass before asking to commit/tag/push):
   - **Tested files equal staged files**: confirm `git diff --name-status` and `git ls-files --others --exclude-standard` both print nothing (repeat after the last gate).
   - Zero-symlink check: `find . -not -path './.git/*' -type l` and `git ls-files --stage | grep '^120000'` (both empty; `CLAUDE.md` is a regular file).
   - Public-repo privacy & secret audit: run every check in `orca-gchat-release`'s `references/release-checklist.md` (section 2), covering both the working folder and `--cached` staged copies, and read the staged diff and `git log -p origin/main..` for names and unquoted hyphenless project IDs.
   - Full offline Orca plugin suite:
     ```sh
     orca plugin types . --json
     orca plugin validate . --json
     orca plugin inspect . --json
     orca plugin test . --json
     orca plugin check . --json
     ```
     Confirm `valid: true`, `errors: []`, `ℹ fail 0` on `test` stderr, and empty `issues` and `warnings` for every scenario.
   - APM audit (when `apm.yml` exists and `apm` is installed):
     ```sh
     apm audit --ci --no-policy
     ```

3. **Dry-run exit**: if `--dry-run` is set, stop here and report gate results and planned release actions.

4. **User confirmation gate**:
   Pause and show previous → target version, full manifest diff and whether users must re-approve, gate results (test & scenario counts), `git diff --cached --stat`, and the exact Step 5 commands. Wait for an explicit yes before committing, tagging, or pushing.

5. **Commit, verify `release-entry`, tag & push atomically** (after confirmation):
   - Commit the staged files: `git commit -m "chore(release): v<X.Y.Z>"`.
   - Run `orca plugin release-entry . --json` **before** tagging or pushing (works offline on `HEAD`). Continue only if `result.entry.version === "<X.Y.Z>"` and `result.note` is **strictly absent**, without exception (it still exits `0` with `ok: true` when uncommitted changes are left out). Record `entry.contentHash` as the release hash (not `inspect`'s hash).
   - Create annotated tag and push atomically:
     ```sh
     git tag -a v<X.Y.Z> -m "v<X.Y.Z>"
     git push --atomic origin main v<X.Y.Z>
     ```
   - Confirm `git rev-parse HEAD` matches both refs returned by `git ls-remote origin refs/heads/main "refs/tags/v<X.Y.Z>^{}"` (use the `^{}` dereferenced commit, not the plain tag object).

6. **Post-release verification** (get user OK before replacing the live plugin):
   - Record the starting state of **both** copies via `orca plugin list --json`: whether `fizzory.gchat-bot-connector` is `running` (counting `idle` and `errored` as running), `disabled`, or `absent`, and whether `local.gchat-bot-connector` is `running`, `pending`, or `absent`. Agree on recovery before unloading an active dev copy (which copy should answer afterwards, and that dev comes back if the install/update is declined or fails).
   - If dev mode is loaded, export its Setup Profile outside the repo first if needed (checklist section 4), then run `orca plugin dev unload local.gchat-bot-connector --json` and keep the `result.path` it prints for recovery.
   - Run `orca plugin update fizzory.gchat-bot-connector --json` (or `orca plugin install fizzory/orca-gchat@v<X.Y.Z> --json` for a fresh install).
   - On exit code `3`, check `error.code`:
     - `approval_required`: show the user publisher `fizzory`, repo, commit, and access grants before re-running with the printed `--approve <fingerprint>`.
     - `approval_stale`: never retry the old fingerprint; review the newly listed access with the user and use the new fingerprint.
   - If the result is `status: "pinned"`, nothing was updated — ask the user before installing `@v<X.Y.Z>` over the commit pin.
   - A disabled plugin stays disabled after `update` — leave it that way unless the user explicitly asks to enable it (`orca plugin enable fizzory.gchat-bot-connector --json`, which also requires approval).
   - Verify via `orca plugin list --json` and `orca plugin logs fizzory.gchat-bot-connector --json`: confirm `isDev: false`, `version: "<X.Y.Z>"`, `status: "running"` (or `"disabled"` if it started that way), `restarts: 0`, `needsReconsent: false`, `source.resolvedCommit` equals `HEAD`, and `source.contentHash` equals the `release-entry` hash.
   - **Never end with both copies running, or with none if one was running before** — both on refusal/cancellation/failure AND after a successful `update` of a disabled installed copy when dev was the only active listener. Re-check `orca plugin list --json`, and start a copy only while the other is absent, `disabled`, or `pending` (using the saved `result.path` for `orca plugin dev load <path> --json`; exit code `3` needs approval here too).
