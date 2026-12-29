# Release Checklist, Privacy Gates & Rollback Reference

## 1. Manifest Audit

Verify every field in `orca-plugin.json`:

| Field | Required Value / Rule |
| --- | --- |
| `manifestVersion` | `2` |
| `id` | `"gchat-bot-connector"` (never prefix with `orca-`) |
| `publisher` | **Omitted** (Orca derives `fizzory` from `github.com/fizzory/orca-gchat`) |
| `version` | Strict semver `X.Y.Z` matching tag `vX.Y.Z` |
| `engines.orca` | `">=1.4.276"` (raise only if using newer manifest/API fields) |
| `execution` | `"trusted-worker"` |
| `repository` / `homepage` | `"https://github.com/fizzory/orca-gchat"` |
| `license` | `"MIT"` |
| `capabilities` | Minimal set (`storage:own`, `secrets:own`, `settings:own`, `notifications:show`) |

Compare the whole manifest with the previous release, because new commands, shortcuts, and panels also need user approval:

```sh
git diff "$(git describe --tags --abbrev=0)" -- orca-plugin.json
```

## 2. Public-Repo Privacy & Secret Audit

Run all five from the repository root before every commit, after staging. They search both the files in the folder, except ignored ones, and the staged copies that the commit will publish. **Every command must print nothing.**

```sh
# 1. Symlinks
find . -not -path './.git/*' -type l
git ls-files --stage | grep '^120000'

# 2. Email addresses
for where in --untracked --cached; do
  git grep -nIoE $where '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
done | grep -vE '(@(example\.com|example-gchat-project\.iam\.gserviceaccount\.com)|:service-123456789012@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com)$'

# 3. Project IDs and numbers, Space and user IDs, UUIDs, home folders
for where in --untracked --cached; do
  git grep -nIowE $where \
    -e 'projects/([a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,20})' \
    -e "[A-Za-z_]*([Pp]roject|PROJECT)([ _]?(id|Id|ID))?(['\"]? *[:=] *['\"]|=)[a-z][a-z0-9-]{4,28}[a-z0-9]" \
    -e "[A-Za-z_]*([Pp]roject|PROJECT)([ _]?(id|Id|ID))?['\"]? *[:=]+ *['\"]?[a-z][a-z0-9]*(-[a-z0-9]+)+" \
    -e "[A-Za-z_]*([Pp]roject|PROJECT)[ _]?([Nn]umber|NUMBER)['\"]? *[:=]+ *['\"]?[0-9]{6,20}" \
    -e '--project[= ][a-z][a-z0-9-]{4,28}[a-z0-9]' \
    -e 'spaces/[A-Za-z0-9_-]{10,}' -e 'users/[0-9]{13,}' -e '[0-9]{12}' \
    -e '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' -e '/(Users|home)/[A-Za-z0-9._-]+'
done | grep -vE '[^A-Za-z0-9-](example-gchat-project|himmes-example-001|123456789012|0{12}|5{12}|[19]0{10}[1-3]|11111111-2222-4333-8444-555555555555)$'

# 4. Private keys and tokens, tests included (file names only, so no secret is printed)
for where in --untracked --cached; do
  git grep -lIE $where \
    -e '(MII|MIG|MHc|b3BlbnNzaC1)[A-Za-z0-9+/]{40}' -e 'private_key_id"?: *"[0-9a-f]{40}' \
    -e 'ya29\.[A-Za-z0-9_-]{20}' -e 'AIza[A-Za-z0-9_-]{35}' -e 'eyJ[A-Za-z0-9_-]{10,}\.eyJ' \
    -e 'gh[pousr]_[A-Za-z0-9]{36}' -e 'github_pat_[A-Za-z0-9_]{20}'
done

# 5. Files that must never be tracked
git ls-files --cached --others --exclude-standard |
  grep -E '(^|/)(orca-gchat-[^/]*\.json|\.env[^/]*|[^/]*\.(tfstate|tfvars|pem|p12|key)(\..*)?|[^/]*(secret|credential)[^/]*\.json)$'
```

If a command reports a new fixture, replace it with one of the synthetic values above instead of loosening the pattern. A hit that you cannot find in the file is in its staged copy: `git show :<path>`.

Then read what patterns cannot judge:

- `git diff --cached --name-status` for paths that do not belong in this commit.
- `git diff --cached "$(git describe --tags --abbrev=0)"` for names of people, companies, bots, Spaces, and hosts, and for unquoted project IDs without a hyphen, which look like code to the patterns.
- `git log -p origin/main..`, because a value added and later removed in unpushed commits still gets published.

If you change a file after this, stage it and run everything again. What you tested must be exactly what you commit, so `git diff --name-status` and `git ls-files --others --exclude-standard` must print nothing either.

## 3. Catalog `release-entry` Verification

`orca plugin release-entry . --json` reads **committed `HEAD`**, not the working tree, and needs no network. Run it after the commit and before the tag. In `result`:

- `note` is absent, without exception. Any modified or untracked file adds one ("uncommitted changes are not in this release"), still with `ok: true` and exit code `0`. If it is there, stop before tagging.
- `entry.version` is `X.Y.Z`, and `entry.commit` equals `git rev-parse HEAD`.
- `entry.capabilities` and `entry.contributes` match what the user approved.
- `entry.contentHash` is the release hash. Do not take it from `orca plugin inspect`, which hashes the working folder, ignored files included.
- `pluginKey` is `local.gchat-bot-connector`. That is normal for a folder.

To publish through a catalog, add `entry` as the first item in the plugin's `releases` list.

## 4. Approval, Update & Rollback Rules

| Situation | What Orca does |
| --- | --- |
| First install, or enabling a disabled plugin | Exits `3`; needs `--approve <fingerprint>` |
| Installing over a disabled plugin | Exits `3`; approving it also turns the plugin **on** |
| Update with no added access | Keeps its approval |
| Update that adds capabilities, commands, shortcuts, or panels, raises `execution`, or changes repository | Exits `3` and keeps running the old version until approved. Say so in the release notes |
| Update of a disabled plugin | Installs it but leaves it disabled |
| Update of a copy pinned to a commit | Changes nothing; reports `status: "pinned"` |

**Approvals**: on exit code `3` nothing has changed yet. Check `error.code`:

- `approval_required`: check publisher `fizzory`, source `https://github.com/fizzory/orca-gchat`, the commit, and the listed access. Show them to the user, and rerun with the printed `--approve <fingerprint>` only after they agree.
- `approval_stale`: the version, files, or access changed after that fingerprint was printed. Never retry it. Review the newly listed access with the user and use the new fingerprint.

**Keep old tags immutable**: installed copies and catalog entries record the exact commit and hash, so a moved tag no longer matches them. Cut `vX.Y.(Z+1)` instead.

### Roll Back or Pin

`<PREV>` is the version to go back to, or the one to pin.

1. **Record the starting state and get the user's OK**, because this replaces the code behind their live bot.
   ```sh
   orca plugin list --json
   git rev-parse "v<PREV>^{commit}"
   ```
   Note the installed `version` and `source.resolvedCommit`, and the status of **both** copies: `running`, `pending`, `disabled`, or absent. Count `idle` and `errored` as running, because that copy can start pulling again. Tell the user which version replaces which.
   - The installed copy is disabled: say that approving the install turns it on, and ask whether it should stay on afterwards.
   - The dev copy is the only one running: the live bot depends on it. Before you unload it, agree which copy should answer afterwards, and that step 5 brings dev back if the rollback is declined or fails.
2. **Unload the dev copy**, if one is listed, and keep the `result.path` it prints for step 5:
   ```sh
   orca plugin dev unload local.gchat-bot-connector --json
   ```
3. **Install the old release over the current one by its full commit**, which pins it. Never uninstall first: that deletes the saved setup.
   ```sh
   orca plugin install fizzory/orca-gchat@<commit> --json
   ```
   Use the commit from step 1. A plain `git rev-parse v<PREV>` prints the tag object's ID instead, and installing `@v<PREV>` lets the next update move the copy back to the newest release. On exit code `3`, follow **Approvals** above. If the user declines or the install fails, go to step 5. Otherwise check `result.source.ref` in the output: it must be the full commit. That is the pin, and `orca plugin list` does not show it.
4. **Verify the live state**:
   ```sh
   orca plugin list --json
   orca plugin logs fizzory.gchat-bot-connector --json
   ```
   Confirm `isDev: false`, `version: "<PREV>"`, `source.resolvedCommit` equal to that commit, `status: "running"`, `restarts: 0`, `needsReconsent: false`, and no new errors in the logs.
5. **Restore the state from step 1**, also after a refusal, a cancellation, or an error. Never end with both copies running, or with none if one was running before. Check `orca plugin list --json` again, then do what applies, in this order:
   - The installed copy started disabled and the user did not ask to keep it on: run `orca plugin disable fizzory.gchat-bot-connector --json` and confirm `status: "disabled"`.
   - Dev was the only one running, and the rollback did not happen or you agreed that dev answers afterwards: run `orca plugin dev load <path> --json` with the path from step 2. If this run turned the installed copy on, disable it first.
   - The installed copy was running and no longer is: run `orca plugin enable fizzory.gchat-bot-connector --json`.

   Start a copy only while the other one is absent, `disabled`, or `pending`, so they never pull together. Exit code `3` needs the user's OK here too. If neither copy can be brought back, tell the user their bot is not answering.
6. After a successful rollback, **tell the user the copy is pinned**, so `orca plugin update` skips it, and which copy is running now. Once a fixed version ships, install `@vX.Y.Z` to follow releases again.

**Before you recommend `orca plugin update`** for any copy, check whether it is pinned. Orca keeps `source.ref` in `plugins/plugins.lock.json` in its data folder (`~/Library/Application Support/orca` on macOS). A 40-character commit is a pin; a tag such as `vX.Y.Z` follows releases.

### Move a Setup from Dev to Installed

Needed only when the installed copy was never set up. The two copies store data separately. A Setup Profile keeps the `authMode` but carries **no credentials and no routes** (paired conversations), and it always arrives paused.

1. **Check sign-in before you stop anything**, and record what `orca plugin list --json` shows. What comes next depends on the `authMode`:
   - `sa-key`: a new installed copy has no key of its own, and importing a profile cannot add one. Stop here and ask the user how it should sign in.
   - `keyless`: the user must be signed in to `gcloud` with an account that may impersonate the runtime service account. The dev copy's Health Check shows whether that works, under **Google credentials**.

   Never copy a key between the plugins. Creating a key, role, or subscription changes Google Cloud, so do it only if the user asks.
2. **Export the profile while dev is still loaded**, with **Export setup profile** in the panel or:
   ```sh
   orca plugin dev request local.gchat-bot-connector ui.exportProfile --json
   ```
   It holds the real project ID, project number, and service account email, so save it outside the repository.
3. **Unload dev, then check passively.** Have the user import the profile in the installed plugin's panel and run **Google Chat: Run Health Check**, which never pulls. **Google credentials** and **Event stream permission** must both pass before pairing. If either fails, do not pair: tell the user, and put back what step 1 recorded.
4. **Warn before pairing.** Pairing starts pulling from the live subscription at once. The installed copy acknowledges every message there and drops those for conversations it has not paired, including messages that queued up while no bot was running. They are not delivered again. Pair only after the user accepts that.
