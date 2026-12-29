---
name: orca-gchat-dev
description: Develops, debugs, tests, and verifies the orca-gchat plugin, the Orca connector for Google Chat bots. Use before any code change, bug hunt, or test run in this repository, including src/, infra/, scripts/, or orca-plugin.json features, settings, and dependencies, panel UI scenarios, orca plugin dev, test, check, or shot loops, and switching between the dev and installed plugin. Also use for connector symptoms such as a bot that does not answer, loses or cuts off messages, replies in the wrong thread, DM, or Space, ignores card clicks, skips orca-gchat-outbox-v1 posts or needs_you cards, hits 429s, or fails pairing or the Health Check, even when the request names only the symptom. NOT for version bumps, tags, publishing, release checks, or rollback (use orca-gchat-release); NOT for creating or editing skills, prompts, or APM packages (use agent-primitive-manager, or .apm/README.md where it is not installed).
---

# orca-gchat Developer Workflow

Feature work, bug fixes, debugging, and verification in `fizzory/orca-gchat`. Run every command from the repository root.

Read [references/invariants-and-modules.md](./references/invariants-and-modules.md) before changing messaging, identity, outbox, or setup code, or to find the code and test behind a symptom. For generic plugin API questions, run `orca skills get orca-plugin-authoring`.

## Quick Decision Guide

| Task | Path |
| --- | --- |
| Change worker, core, gchat, bridge, or setup logic | Edit the module and its sibling test → Offline Verification Loop |
| Change `src/panel.tsx` or `src/protocol.ts` | Panel Scenarios → Offline Verification Loop |
| The installed bot misbehaves | Read `orca plugin logs fizzory.gchat-bot-connector --json`, ask the user to run **Google Chat: Run Health Check** in Orca, then reproduce it in a test. No plugin swap needed |
| Try a change against real Google Chat | Safe Dev vs Installed Switch |
| Cut, tag, publish, or roll back a release | Switch to `orca-gchat-release` |

## Safe Dev vs Installed Switch

`local.gchat-bot-connector` (this folder) and `fizzory.gchat-bot-connector` (installed) are separate plugins with separate storage, and each resumes its own listener on start. Running both on one Pub/Sub subscription splits the messages between them, so swap them instead.

1. **Record the starting status of both copies.** Step 6 depends on it:
   ```sh
   orca plugin list --json
   ```
   The installed plugin is enabled, disabled, or absent. The dev copy is `running`, `pending` (waiting for approval, so nothing in it runs), or absent. Count `idle` and `errored` as running, because that copy can start pulling again.
   - Only the dev copy is running: there is nothing to swap. Go to step 4, and leave it loaded at the end.
   - Both are running: tell the user they are splitting messages and ask which one to keep.
2. **Check that the dev copy can sign in, while the live bot still runs.** Skip this if the user already set up the dev copy. Otherwise have them click **Export setup profile** in the installed plugin's panel and save the file outside this repository. The profile keeps the `authMode` but carries **no credentials and no routes** (paired conversations), and it always arrives paused. What comes next depends on that `authMode`:
   - `sa-key`: a new dev copy has no key of its own, and importing a profile cannot add one. Stop here and ask the user how the dev copy should sign in.
   - `keyless`: the user must be signed in to `gcloud` with an account that may impersonate the runtime service account. The installed plugin's Health Check shows whether that works, under **Google credentials**.

   Never copy a key between the plugins. Creating a key, role, or subscription changes Google Cloud, so do it only if the user asks.
3. **Get the user's OK, then swap.** Tell them the live bot stops answering until step 6. Agree on the cleanup now, so the bot is never left off waiting for an answer: unload the dev copy if this run loads it or activates a `pending` one, then re-enable the installed plugin. If the dev copy was paired before, give the step 5 warning now, because it starts pulling as soon as it loads.
   ```sh
   orca plugin disable fizzory.gchat-bot-connector --json   # skip if it started disabled or absent
   orca plugin dev load . --json
   # or stream logs, reloads, and checks until Ctrl-C (use a background terminal):
   orca plugin dev watch . --check --json
   ```
   Saves reload by themselves; `orca plugin dev reload .` is only for a missed save or changed commands or shortcuts.
4. **Check passively before pairing.** If the dev copy is new, have the user import the Setup Profile in its panel. Then read the logs and run the 5-point Doctor, which never pulls:
   ```sh
   orca plugin logs local.gchat-bot-connector --json
   orca plugin dev request local.gchat-bot-connector ui.runCheck --json
   ```
   `auth` and `pubsub` must both be `pass`. If either is not, do not pair: tell the user what failed and go to step 6. The output holds live project, Space, and user identifiers, so keep it out of commits, issues, and PRs.
5. **Warn before pairing.** Pairing starts pulling from the live subscription at once. The dev copy acknowledges every message there and drops those for conversations it has not paired, including messages that queued up while the live bot was off. They are not delivered again. Cancelling the pairing does not stop this; unloading the dev copy does. Pair only after the user accepts that.
6. **Put the starting state back**, also after a cancel, a refused approval, or an error. Stop any `dev watch` first. Ctrl-C may already unload the folder, while a refused `dev load` leaves it loaded as `pending`, so check `orca plugin list --json` before you act:
   ```sh
   orca plugin dev unload . --json   # if this run loaded it or activated a pending one
   orca plugin list --json           # confirm that it is gone, or still pending if it started that way
   orca plugin enable fizzory.gchat-bot-connector --json   # only if step 3 disabled it
   ```
   If the dev copy was already running, leave it loaded when you did not swap. When you did, unload it too before you enable the installed plugin. After you unload a folder that started `pending`, do not load it again: Orca remembers its approval, so it would start at once. Never enable a plugin that started disabled or absent.

**Approvals**: exit code `3` means Orca needs the user's consent, and nothing new runs until it has it. Check `error.code`:
- `approval_required`: expect it on the first `dev load`, whenever access grows, and every time you re-enable the installed plugin. Show the user the access it lists, and rerun with the printed `--approve <fingerprint>` only after they agree.
- `approval_stale`: the plugin or its access changed after that fingerprint was printed. Never retry the old one. Review the newly listed access with the user and use the new fingerprint.

The OK from step 3 covers re-enabling only the same version with the same access.

## Offline Verification Loop

Run after every change:

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
```

Expected:
- `validate` → `valid: true`, `errors: []`.
- `inspect` → `valid: true`, and `plugin.grants` still shows `execution: "trusted-worker"` with no new capabilities, commands, shortcuts, or panels. Flag any addition to the user, because everyone who installed the plugin must approve it.
- `test` → exit `0`. The counts are in the stderr summary (`ℹ fail 0`), not in the JSON.
- `check` → empty `issues` and `warnings` for all 11+ scenarios, and each `summary` describes the state you expect.

## Panel Scenarios

A new panel state needs the same name in three places:

1. `UiScenarioName` in `src/protocol.ts` (`'setup-step1'`)
2. a synthetic snapshot in `SCENARIOS` in `src/scenarios.ts`
3. a `defineCheck` entry in `src/panel.check.ts` (`setupStep1: { storage: { 'ui.scenario': 'setup-step1' } }`)

With only the third, `check` still passes: the worker ignores the unknown name, renders the default setup panel, and runs the real `gcloud` and `orca` CLIs. Read the new entry's `summary` to catch this.

Then look at the panel in both themes, using the camelCase key. Give each theme its own `--out` file, because both use the same file name by default:

```sh
orca plugin shot . --scenario setupStep1 --theme dark --out .orca/shots/setupStep1-dark.png --json
orca plugin shot . --scenario setupStep1 --theme light --out .orca/shots/setupStep1-light.png --json
```

Open both PNGs. The command needs Orca's window hidden or minimized. If it refuses, ask the user to minimize Orca, or say that you checked only `summary`.

## Before You Commit

1. **Zero symlinks**, even in ignored folders: `validate` misses them, but `inspect` and installs fail on them. Keep `CLAUDE.md` a regular file containing `@AGENTS.md`.
   ```sh
   find . -not -path './.git/*' -type l
   ```
   Expected: empty output.
2. **Synthetic data only**, because this repository is public: `@example.com`, `example-gchat-project`, `123456789012`, `OpsBot`, `remote-ops-host`. Never commit real project IDs or numbers, Space or user IDs, emails, names, keys, tokens, `.tfstate`, or `orca-gchat-*.json`. Before every commit, stage your changes and **run all five privacy scans** in section 2 of the `orca-gchat-release` skill's `references/release-checklist.md`. Each must print nothing. Then read `git diff --cached` for names, which no pattern can catch.
3. **No npm packages**: Orca installs the Git tree as is and never runs `npm install`, so a package import fails for users.
   ```sh
   grep -rhoE "(from|import|require)[ (]*'[^.'][^']*'" src | sort -u
   ```
   Expected: only `node:*`, `orca`, `orca/worker`, and `orca/testing`.
4. **Manifest identity**: `id` stays `"gchat-bot-connector"` (Orca reserves the `orca-` prefix) and `publisher` stays omitted.

## Common Traps

- **Calling `:pull` in diagnostics** takes events from the active listener. Keep `src/core/doctor.ts` on `:testIamPermissions` only.
- **Trusting `message.sender` on card clicks** gives you the bot, not the person. `src/gchat/events.ts` takes the actor from `chat.user` (add-on events) or the top-level `user` (classic `CARD_CLICKED`).
- **Wrapping solo-owner prompts** pollutes Orca chat bubbles and tab titles. Keep them verbatim and rely on the verified `preSendBoundary` in `src/orca/bridge.ts`.
- **Sending `messageReplyOption` without a thread** makes Google Chat return HTTP 400.
- **Editing generated APM folders** (`.claude/`, `.agents/`, `.kiro/`) is undone by the next `apm install`. Edit `.apm/packages/` instead.
