# Google Chat Bot Connector Setup Guide

Connect local and paired remote Orca bots to Google Chat Spaces and 1:1 Direct Messages over Cloud Pub/Sub pull — with zero Python daemons, zero reverse tunnels, and zero raw service account keys on disk or in Terraform state.

## 1. Install the Plugin

Install from GitHub:

```sh
orca plugin install fizzory/orca-gchat --json
```

When installing from a local clone of this repository, run `orca plugin install . --json` from the repository root instead.

Review the consent summary (capabilities are limited to `storage:own`, `secrets:own`, `settings:own`, and `notifications:show`), approve the fingerprint displayed by Orca, then open **Google Chat** in the right sidebar.

---

## 2. Flow A — In-Plugin Setup (Zero Cloud Console Clicks)

1. Pick your target **Orca Bot** (local or paired remote server) and **Google Cloud project**.
   - Click **Sign in to Google** if `gcloud` is not signed in. Sign-in uses `--no-activate` so your default `gcloud` account and project are never changed.
   - Preflight verifies project access, operational IAM permissions, soft billing status, org policies, OS keyring protection, and checks `GET gsuiteaddons.googleapis.com/v1/projects/{number}/chatAppConfig?view=FULL` so an existing Chat app (such as `himmes`) is never overwritten.
2. Click **Connect Google Chat**. A persistent background job:
   - Enables `chat`, `pubsub`, `gsuiteaddons`, `iam`, and `iamcredentials` APIs.
   - Verifies the exact add-on publisher agent (`service-<PROJECT_NUMBER>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`), creates `orca-gchat-events` + pull subscription `orca-gchat-sub`, and binds `roles/pubsub.publisher` on the topic only.
   - Configures GA `chatAppConfig` via REST PATCH and reads back `markupSyntax` (`MARKUP_SYNTAX_MARKDOWN` by default). If denied or classic-only, it provides an exact Cloud Console checklist fallback.
   - Creates/verifies runtime SA `orca-gchat-bot`, binds `roles/pubsub.subscriber` on the subscription, and stores an OS-keyring SA key (`secrets:own`, piped privately via `-`) — automatically falling back to **Keyless SA impersonation** (`generateAccessToken`) if org policy blocks key creation or the OS keyring is unavailable.
3. Send the single-use pairing code (`ORCA-XXXX`) in DM or Space `@mention` to your Chat app, confirm the sender + destination in Orca, and wait for the verified `HTTP 200` test reply before status switches to **Connected**.

Adding a second Space or DM reuses the same Connection with zero GCP steps.

---

## 3. Flow B — Admin Script or Infrastructure-Only Terraform

For teams where an admin provisions GCP once for one designated connector host:

### Shell Script
```sh
./scripts/provision-gchat.sh \
  --project YOUR_PROJECT_ID \
  --account admin@example.com \
  --name "Orca Helper" \
  --auth-mode keyless \
  --out ./orca-gchat-profile.json
```

### Terraform (Zero Private Keys in State)
```sh
cd infra/terraform
terraform init
terraform apply \
  -var="project_id=YOUR_PROJECT_ID" \
  -var="project_number=YOUR_PROJECT_NUMBER" \
  -var="keyless_operator_email=operator@example.com"
terraform output -raw setup_profile_json > orca-gchat-profile.json
```

In Orca, expand **Use existing setup or admin profile**, enter the path to `orca-gchat-profile.json`, click **Import**, and pair your first Space or DM.

---

## 4. Migrating from `himmes` (Paused Import)

Expand **Use existing setup or admin profile** and enter `~/.himmes/config.toml`. Only `[chat]` fields (`project`, `subscription`, `space`, `sa_key`) are read; unrelated sections such as `[alerts]` / `alert_webhook` are skipped. The imported connection always starts **Paused**.

Choose one mode before resuming:
- **Coexist safely (Recommended)**: Creates an independent pull subscription (`orca-gchat-coexist-sub`) on the same topic so disjoint Spaces run side-by-side without stealing `himmes` events.
- **Take over from himmes**: Stop the `himmes` listener and disable its auto-restart first, tick the confirmation box, then resume. To roll back, pause/disconnect Orca BEFORE restarting `himmes`.

---

## 5. Tunnel-Free Proactive Posts (Paired Item Outbox)

Bots on local or paired remote servers can open Google Chat threads or post interactive cards without any loopback HTTP tunnel by commenting on an Orca Bot item **from their own bot chat** (matching `item.chatId` when set) with a fenced `orca-gchat-outbox-v1` block targeting a paired `spaceName`.

### Teaching Bots Their Paired Space IDs

Because the connector keeps user prompts verbatim and does not inject route tables into inbound messages, give a bot its approved destination `spaceName`s (from the **Google Chat** panel's Routes list) and the `orca-gchat-outbox-v1` schema in the bot's own instructions/memory (e.g. a small table mapping human Space names like `Bot - Test` to `spaces/...`). Unpaired `spaceName`s, owner-authored comments, duplicate `opId`s, and cross-route session rebindings are automatically refused by the poller.

### Example 1 — Open a Proactive Thread (`post_thread`)

````text
```orca-gchat-outbox-v1
{
  "version": 1,
  "opId": "ops-cpu-2026-12-29-001",
  "type": "post_thread",
  "spaceName": "spaces/AAQA_ops9",
  "title": "CPU check complete",
  "text": "Replica lag returned to normal."
}
```
````

### Example 2 — Post an Interactive Decision Card (`ask_card`)

For Spaces, `threadName` is optional (omit it to start a new thread, or pass `${spaceName}/threads/...` belonging to the same session). For 1:1 DMs, cards are always posted flat in the main stream. Each decision supports up to 10 options (`multi: true` renders checkboxes; `multi: false` renders radio buttons or up to 4 quick-choice buttons for a single decision).

````text
```orca-gchat-outbox-v1
{
  "version": 1,
  "opId": "ops-restart-2026-12-29-002",
  "type": "ask_card",
  "spaceName": "spaces/AAQA_ops9",
  "threadName": "spaces/AAQA_ops9/threads/abc123",
  "title": "Restart worker pool?",
  "decisions": [
    {
      "question": "Choose rollout mode",
      "multi": false,
      "options": [
        { "label": "Rolling restart", "detail": "Zero downtime", "recommended": true },
        { "label": "Immediate restart", "detail": "Fastest recovery" }
      ]
    }
  ]
}
```
````

Native Orca `needs_you` items from uniquely mapped threads are mirrored **read-only ("Answer in Orca")** — preserving plain-text questions when no structured decisions exist — and patched automatically to **Answered in Orca**, **Replaced**, or **Closed** when resolved on desktop.

---

## 6. Disconnect & Secret Hygiene

- **Disconnect Google Chat** stops the listener, removes local routes/threads/dedup state, and deletes only plugin-owned `sa:<connectionId>` entries from Orca's OS keyring.
- Google Cloud resources (project, topic, subscription, Chat app, and any imported/shared SA keys) remain intact until you revoke or remove them in GCP.
