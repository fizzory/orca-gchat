---
description: Run the full offline verification suite, zero-symlink check, public-repo privacy audit, and APM integrity audit for orca-gchat. Pass --live to also run the passive Health Check against a loaded dev plugin.
allowed-tools: Bash, Read, Glob, Grep
---

# Verify `orca-gchat`

Run all standard repository verification gates and report a compact pass/fail summary.

## User Input

```text
$ARGUMENTS
```

- Default (no flags): strictly offline verification (never contacts GCP or mutates live plugin state).
- `--live`: also runs the passive 5-point Health Check (`ui.runCheck`) against a loaded `local.gchat-bot-connector` dev plugin. Never calls `:pull` or sends Google Chat messages.

## Workflow

1. **Orca plugin offline suite** (from repository root):
   ```sh
   orca plugin types . --json
   orca plugin validate . --json
   orca plugin inspect . --json
   orca plugin test . --json
   orca plugin check . --json
   ```
   - `validate` → `valid: true`, `errors: []`.
   - `inspect` → `valid: true`, unchanged `plugin.grants`. Note: `inspect`'s `contentHash` hashes the working folder (including ignored files) — use `orca plugin release-entry . --json` on committed `HEAD` for the release hash.
   - `test` → exit `0` and check the stderr summary (`ℹ fail 0`; `test` does not emit a JSON `fail` count).
   - `check` → empty `issues` and `warnings` arrays for every scenario, and read each scenario's `summary` to verify it rendered the expected state.

2. **Zero-symlink check** (`orca plugin validate` misses symlinks, while `inspect` and installs reject them):
   ```sh
   find . -not -path './.git/*' -type l
   git ls-files --stage | grep '^120000'
   ```
   Expected: empty output from both. Confirm `CLAUDE.md` is a regular file containing `@AGENTS.md`.

3. **Public-repo privacy & secret audit** (scans both working folder and `--cached` staged copies; every command must print nothing):
   ```sh
   # Email addresses (never accept arbitrary @gcp-sa-gsuiteaddons... addresses)
   for where in --untracked --cached; do
     git grep -nIoE $where '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
   done | grep -vE '(@(example\.com|example-gchat-project\.iam\.gserviceaccount\.com)|:service-123456789012@gcp-sa-gsuiteaddons\.iam\.gserviceaccount\.com)$'

   # Project IDs and numbers (6-20 digits), Space and user IDs, UUIDs, home folders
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

   # Private keys and tokens, tests included (file names only)
   for where in --untracked --cached; do
     git grep -lIE $where \
       -e '(MII|MIG|MHc|b3BlbnNzaC1)[A-Za-z0-9+/]{40}' -e 'private_key_id"?: *"[0-9a-f]{40}' \
       -e 'ya29\.[A-Za-z0-9_-]{20}' -e 'AIza[A-Za-z0-9_-]{35}' -e 'eyJ[A-Za-z0-9_-]{10,}\.eyJ' \
       -e 'gh[pousr]_[A-Za-z0-9]{36}' -e 'github_pat_[A-Za-z0-9_]{20}'
   done

   # Files that must never be tracked
   git ls-files --cached --others --exclude-standard |
     grep -E '(^|/)(orca-gchat-[^/]*\.json|\.env[^/]*|[^/]*\.(tfstate|tfvars|pem|p12|key)(\..*)?|[^/]*(secret|credential)[^/]*\.json)$'
   ```

4. **Workspace APM integrity audit** (when `apm.yml` exists and `apm` is installed):
   ```sh
   apm audit --ci --no-policy
   ```
   Confirm exit code `0` with no drift or hidden Unicode findings.

5. **Optional live passive check** (only when `$ARGUMENTS` contains `--live`):
   - Check `orca plugin list --json` first. Run `ui.runCheck` only if `local.gchat-bot-connector` is currently loaded and active (never load a second Pub/Sub consumer beside `fizzory.gchat-bot-connector`):
     ```sh
     orca plugin dev request local.gchat-bot-connector ui.runCheck --json
     ```
   - Verify all 5 passive Doctor checks (`orca`, `auth`, `pubsub`, `loop`, `membership`). Keep its output out of commits, issues, and PRs because it includes live project, Space, and user IDs.

6. **Report**:
   Output a concise Markdown table with each check, status (`PASS` / `FAIL` / `SKIPPED`), and key metrics (`test pass/total` from stderr, `scenario count`, symlink count, privacy findings, APM status), followed by any blockers or failed commands.
