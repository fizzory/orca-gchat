# Workspace APM Workflow (`orca-gchat`)

This repository uses [Microsoft APM](https://microsoft.github.io/apm/) (workspace scope only — never `-g`) to keep shared developer skills, slash prompts, and Kiro steering rules synchronized across **Claude Code**, **Codex**, **Kiro**, and **Antigravity**.

## Canonical Sources vs Generated Outputs

**Never edit generated target folders directly.** Edit the canonical source under `.apm/packages/` (or `apm.yml`), then run `apm install`.

| Primitive | Canonical Source (edit here) | Generated Targets (gitignored) |
| --- | --- | --- |
| **Shared Skills** (`orca-gchat-dev`, `orca-gchat-release`) | `.apm/packages/orca-gchat-skills/.apm/skills/<name>/` | `.claude/skills/`, `.agents/skills/` (Codex + Antigravity), `.kiro/skills/` |
| **Slash Prompts** (`verify`, `release`) | `.apm/packages/orca-gchat-commands/.apm/prompts/<name>.prompt.md` | `.claude/commands/*.md`, `.kiro/prompts/*.md` |
| **Kiro Steering** (`orca-gchat`) | `.apm/packages/orca-gchat-steering/.apm/instructions/orca-gchat.instructions.md` | `.kiro/steering/*.md` |

### Non-APM Files (Tracked, Never Overwritten)

- `AGENTS.md` — canonical cross-agent repository guide.
- `CLAUDE.md` — regular file containing `@AGENTS.md` (**never a symlink**: `orca plugin inspect` and Git installs reject symlinks in plugin trees).
- `CONTRIBUTING.md`, `README.md`, `docs/`, `src/`, `infra/`, `scripts/`, `orca-plugin.json`.

## First-Time Clone Setup

1. Install Microsoft APM v1.0.0+ ([docs](https://microsoft.github.io/apm/)):
   ```sh
   brew install microsoft/apm/apm    # macOS (Homebrew); see docs for Linux / Windows
   ```
2. Materialize all workspace targets and verify lockfile integrity:
   ```sh
   apm install
   apm audit --ci --no-policy
   ```
3. Restart your agent harness session if it was already open so newly generated skills, prompts, and steering load.

## Day-to-Day Workflow

1. Edit the canonical source under `.apm/packages/` (or `apm.yml`).
   - For skill edits (`orca-gchat-skills`), validate changes with native skill-creator tooling before folding them into `.apm/packages/orca-gchat-skills/`.
2. Regenerate all targets and update `apm.lock.yaml`:
   ```sh
   apm install
   ```
3. Audit for drift, hidden Unicode, and lockfile integrity:
   ```sh
   apm audit --ci --no-policy
   ```
4. Commit canonical sources under `.apm/packages/`, `apm.yml`, and `apm.lock.yaml` (generated target folders are gitignored).

## Recovering an Accidental Direct Edit to a Generated Folder

If a tool or developer edited a file inside `.claude/skills/`, `.claude/commands/`, `.agents/skills/`, `.kiro/skills/`, `.kiro/prompts/`, or `.kiro/steering/`:

```sh
# 1. Export local edits as patches before regenerating
apm export-patch --out patches/

# 2. Apply patches/*.patch to the canonical source under .apm/packages/, then delete patches/

# 3. Restore all targets cleanly and verify
apm install --force
apm audit --ci --no-policy
```
