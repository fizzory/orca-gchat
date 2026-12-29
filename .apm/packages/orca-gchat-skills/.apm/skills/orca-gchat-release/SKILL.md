---
name: orca-gchat-release
description: Prepares, audits, tags, publishes, verifies, and rolls back semver releases of the public fizzory/orca-gchat Orca plugin. Use before any release step or release question in this repository, including cutting, shipping, publishing, or tagging a version, moving or deleting a tag, bumping the orca-plugin.json version, checking this public repository or its commits for leaked private data (emails, project IDs, keys) or symlinks, explaining whether or why an update asks users to approve the plugin again, generating the orca plugin release-entry catalog JSON, or confirming, updating, pinning, or rolling back the installed fizzory.gchat-bot-connector. NOT for feature work, bug fixes, tests, or panel debugging (use orca-gchat-dev); NOT for creating or editing skills, prompts, or APM packages (use agent-primitive-manager, or .apm/README.md where it is not installed).
---

# orca-gchat Release Workflow

Publish one verified semver release of `fizzory/orca-gchat`. Run every command from the repository root.

[references/release-checklist.md](./references/release-checklist.md) has the manifest rules, the privacy audit commands, the `release-entry` checks, and the approval, update, and rollback rules. To roll back or pin an installed copy, skip the sequence below and follow **Roll Back or Pin** in its section 4 from start to end.

## Hard Safety Rules

- **Confirm before publishing**: never commit, tag, push, or change a remote ref until every gate passes and the user approves the exact commands.
- **Published tags are permanent**: never move, delete, or force-push `vX.Y.Z`. Fix a bad release with `vX.Y.(Z+1)`.
- **Protect plugin identity**: keep `orca-plugin.json` `id` as `"gchat-bot-connector"` (never prefix with `orca-`) and leave `publisher` omitted. Changing either makes a different plugin, and users lose their setup.
- **Single Pub/Sub consumer**: unload `local.gchat-bot-connector` before installing, updating, or enabling `fizzory.gchat-bot-connector`.
- **Never uninstall** to test a release or roll back: `orca plugin uninstall` deletes the plugin's saved data.

## Gated Release Sequence

### 1. Prepare the Release

```sh
git fetch origin
git status -sb
git diff --cached --name-status
git tag --list "vX.Y.Z"
git ls-remote --tags origin "refs/tags/vX.Y.Z"
git diff "$(git describe --tags --abbrev=0)" -- orca-plugin.json
```

- Be on `main` and not behind `origin/main`. `X.Y.Z` is strict semver, and the tag exists neither locally nor on `origin`.
- Review what is already staged (`git diff --cached --name-status`) before you add anything, because the commit publishes all of it. Ask the user about any path you did not expect, and unstage it only with their OK.
- Set `"version": "X.Y.Z"` in `orca-plugin.json` now, so the gates check what will ship.
- Work out whether users must approve again. Added capabilities, commands, shortcuts, or panels, a higher `execution` level, or a different repository require it; removals do not.
- Stage only the paths you reviewed with `git add <paths>`. `git add -A` also publishes strays such as `patches/`.
- Leave nothing modified or untracked, or gate 1 and Step 4 will fail. Ask the user where each leftover belongs: this release, another commit, or outside the repository.

### 2. Mandatory Gates (All Must Pass)

1. **Tested files equal staged files**, because the other gates test the folder but the commit takes what is staged:
   ```sh
   git diff --name-status
   git ls-files --others --exclude-standard
   ```
   Expected: empty output from both. Repeat this gate after the last one, in case a gate or a fix changed a file.
2. **Zero-symlink check**:
   ```sh
   find . -not -path './.git/*' -type l
   ```
   Expected: empty output. Confirm `CLAUDE.md` is a regular file containing `@AGENTS.md`.
3. **Public-repo privacy & secret audit**: run every command in section 2 of [references/release-checklist.md](./references/release-checklist.md). They scan both the folder and the staged copies (`git grep --cached`). Then read the staged diff for names, which no pattern can catch.
4. **Full offline Orca plugin suite**:
   ```sh
   orca plugin types . --json
   orca plugin validate . --json
   orca plugin inspect . --json
   orca plugin test . --json
   orca plugin check . --json
   ```
   Confirm `valid: true`, `errors: []`, `ℹ fail 0` in the stderr of `test`, and empty `issues` and `warnings` for every panel scenario.
5. **APM integrity audit** (when `apm.yml` is present and `apm` is installed):
   ```sh
   apm audit --ci --no-policy
   ```

If a gate makes you change a file, stage it again and rerun all the gates.

### 3. User Confirmation Gate

Pause and show the user:
- Previous version → target `X.Y.Z`
- Manifest diff, and whether users must approve again
- Gate results, with test and scenario counts
- Files in the commit (`git diff --cached --stat`)
- The exact Step 4 commands

Wait for an explicit yes. The original request to release does not count, because the user had not seen this summary.

### 4. Commit, Tag, Push

```sh
git commit -m "chore(release): vX.Y.Z"
orca plugin release-entry . --json
```

Nothing is public yet. Continue only if `result.entry.version` is `X.Y.Z` and `result.note` is **absent**, without exception. The command reports `ok: true` and exits `0` even when the note says that uncommitted changes are not in this release. If there is a note, stop before tagging, tell the user what was left out, and go back to Step 1.

```sh
git tag -a vX.Y.Z -m "vX.Y.Z"
git push --atomic origin main vX.Y.Z
```

`--atomic` keeps a rejected `main` from leaving the permanent tag published. Verify the remote:

```sh
git rev-parse HEAD
git ls-remote origin refs/heads/main "refs/tags/vX.Y.Z^{}"
```

All three commits must match. Use the `^{}` line, because the plain tag line is the tag object and never equals `HEAD`.

### 5. Verify the Published Plugin

This replaces the code behind the user's live bot, so get their OK first.

1. Record the starting status of **both** copies: `running`, `pending`, `disabled`, or absent. Count `idle` and `errored` as running, because that copy can start pulling again.
   ```sh
   orca plugin list --json
   ```
   If the dev copy is listed, unload it, but first:
   - If it is the only one running, the live bot depends on it. Agree with the user which copy should answer afterwards, and that step 4 brings dev back if this is declined or fails.
   - If the installed copy still needs the dev copy's setup, do steps 1 and 2 of **Move a Setup from Dev to Installed** in checklist section 4.
   ```sh
   orca plugin dev unload local.gchat-bot-connector --json
   ```
   Keep the `result.path` it prints. Step 4 loads that folder again if needed.
2. Update, or install for the first time:
   ```sh
   orca plugin update fizzory.gchat-bot-connector --json
   # first install:
   orca plugin install fizzory/orca-gchat@vX.Y.Z --json
   ```
   Exit code `3` means Orca changed nothing and needs the user's consent. Check `error.code`:
   - `approval_required`: normal on a first install or when access grew. Check the publisher (`fizzory`), repository, and access, show them to the user, and rerun with the printed `--approve <fingerprint>` only after they agree.
   - `approval_stale`: the release or its access changed after that fingerprint was printed. Never retry the old one. Review the newly listed access with the user and use the new fingerprint.

   If the user declines or the command fails, go to step 4.

   If the result is `status: "pinned"`, nothing was updated, because an earlier install pinned this copy to a commit. Ask the user before you install `@vX.Y.Z` over it.

   A disabled plugin stays disabled after an update. Leave it that way unless the user asks to turn it on with `orca plugin enable fizzory.gchat-bot-connector --json`, which needs approval too.
3. Verify live state:
   ```sh
   orca plugin list --json
   orca plugin logs fizzory.gchat-bot-connector --json
   ```
   Confirm `isDev: false`, `version: "X.Y.Z"`, `status: "running"` (or `"disabled"` if it started that way), `restarts: 0`, `needsReconsent: false`, `source.resolvedCommit` equal to the release commit, and `source.contentHash` equal to the `release-entry` hash.
4. **Never end with both copies running, or with none if one was running before.** Check `orca plugin list --json` again, also after a refusal, a cancellation, or an error. If this was declined or failed, bring back the copy that was running in step 1. Otherwise make sure the copy you agreed on is running. Start a copy only while the other one is absent, `disabled`, or `pending`:
   - Dev: `orca plugin dev load <path> --json`, with the path from step 1. If this run turned the installed copy on, disable it first.
   - Installed: `orca plugin enable fizzory.gchat-bot-connector --json`.

   Exit code `3` needs the user's OK here too. If neither copy can be brought back, tell the user their bot is not answering.
