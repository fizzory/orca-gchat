# Google Chat Bot Connector Setup Guide

Connect local and paired remote Orca bots to Google Chat Spaces and 1:1 Direct Messages over Cloud Pub/Sub pull — with zero Python daemons, zero reverse tunnels, and zero raw service account keys on disk or in Terraform state.

## Prerequisites

- **Google Workspace Business or Enterprise account required**: Custom Google Chat apps cannot be published or used with consumer `@gmail.com` accounts.
- **Teammate discovery (Test users & Visibility)**: Automatic setup adds the operator to the Chat app's test users (`allowlistedTestingPrincipals`) so you can pair immediately. For teammates to find, DM, or add the app to Spaces, add their emails or a Google Workspace group under the Chat app's **Visibility / Test users** settings in Google Cloud Console (or supply test users during setup).
- **Least-privilege GCP roles for the setup operator** (in-plugin setup or `scripts/provision-gchat.sh`):
  - `roles/serviceusage.serviceUsageAdmin`
  - `roles/pubsub.admin` *(basic `roles/editor` and `roles/pubsub.editor` lack `pubsub.topics.setIamPolicy` and `pubsub.subscriptions.setIamPolicy`)*
  - `roles/iam.serviceAccountAdmin`
  - `roles/iam.serviceAccountKeyAdmin` *(only needed for `sa-key` mode)*
  - `roles/gsuiteaddons.developer` *(includes `gsuiteaddons.chatAppConfigs.*` and `chat.bots.*`)*
  - `roles/browser`
  - `roles/orgpolicy.policyViewer` *(optional — lets preflight inspect effective org policies)*
- **Keyless runtime operator roles** (required by the signed-in `gcloud` account on the designated Orca host when using keyless mode):
  - `roles/iam.serviceAccountTokenCreator` on the runtime service account (`orca-gchat-bot@...`)
  - `roles/serviceusage.serviceUsageConsumer` on the GCP project *(required for `x-goog-user-project` quota billing when calling `generateAccessToken`)*

---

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
   - Click **Sign in with Google** (or **Sign in again** if your session expired) when `gcloud` is not signed in. Sign-in uses `--no-activate` so your default `gcloud` account and project are never changed.
   - Preflight verifies project access, required operational IAM permissions, soft billing status, effective org policies (`--effective` for `iam.disableServiceAccountKeyCreation` and `iam.disableServiceAccountCreation`), OS keyring protection, and checks `GET gsuiteaddons.googleapis.com/v1/projects/{number}/chatAppConfig?view=FULL`. The collision guard fails closed on read errors so an existing Chat app (such as `himmes`) is never overwritten silently.
2. Click **Set up & continue**. A persistent background job:
   - Enables `chat`, `pubsub`, `gsuiteaddons`, `iam`, and `iamcredentials` APIs.
   - Resolves the exact add-on publisher service agent (`service-<PROJECT_NUMBER>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`), creates `orca-gchat-events` + a non-expiring pull subscription `orca-gchat-sub` (`--expiration-period=never`), and binds `roles/pubsub.publisher` on the topic only.
   - Configures GA `chatAppConfig` via REST PATCH and verifies the read-back (`topic`, `ACTIVE`, and `markupSyntax` — `MARKUP_SYNTAX_MARKDOWN` by default). If API configuration is denied or the project uses a classic (non-Add-on) Chat app, it provides an exact Google Cloud Console fallback checklist.
   - Creates/verifies runtime SA `orca-gchat-bot`, binds `roles/pubsub.subscriber` on the subscription, and stores an OS-keyring SA key (`secrets:own`, piped privately via `-`) — automatically falling back to **Keyless SA impersonation** (`generateAccessToken`, granting `roles/iam.serviceAccountTokenCreator` and requiring `roles/serviceusage.serviceUsageConsumer`) if org policy blocks key creation or the OS keyring is unavailable.
3. Send the single-use pairing code (`ORCA-XXXX`) in DM or Space `@mention` to your Chat app, confirm the sender + destination in Orca, and wait for the verified `HTTP 200` test reply before status switches to **Connected**.

Adding a second Space or DM reuses the same Connection with zero GCP steps. Use **Check connection** inside the panel's Connection settings dialog (gear icon) at any time to run the strictly passive 5-point health check.

### Classic (Non-Add-on) Google Chat App Publisher Requirement

Workspace Add-on Chat apps configured via GA `gsuiteaddons` publish Pub/Sub events as `service-<PROJECT_NUMBER>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`.

If you configure the app in Google Cloud Console as a **classic Google Chat app** (not a Google Workspace Add-on), Google Chat publishes events as `chat-api-push@system.gserviceaccount.com` instead. Without that binding, Pub/Sub receives zero events and pairing stays stuck waiting. Grant `roles/pubsub.publisher` on the topic to `serviceAccount:chat-api-push@system.gserviceaccount.com`:
- **Admin script**: pass `--classic-publisher` to `scripts/provision-gchat.sh`.
- **Terraform**: set `-var="enable_classic_chat_publisher=true"`.
- **Manual / Console fallback**:
  ```sh
  gcloud pubsub topics add-iam-policy-binding orca-gchat-events \
    --member="serviceAccount:chat-api-push@system.gserviceaccount.com" \
    --role="roles/pubsub.publisher" \
    --project=example-gchat-project
  ```

---

## 3. Flow B — Admin Script or Infrastructure-Only Terraform

For teams where an admin provisions GCP once for one designated connector host:

### Shell Script

Pass `--account` for the admin running provisioning and `--operator` for the user (or `*.gserviceaccount.com` service account) who runs Orca on the connector host. Keyless grants (`roles/iam.serviceAccountTokenCreator` + `roles/serviceusage.serviceUsageConsumer`) and Chat app test-user access are granted to `--operator` (defaulting to `--account` only when `--operator` is omitted). Add `--classic-publisher` if you plan to configure a classic (non-Add-on) Chat app in Cloud Console.

```sh
./scripts/provision-gchat.sh \
  --project example-gchat-project \
  --account admin@example.com \
  --operator operator@example.com \
  --name "Orca Helper" \
  --auth-mode keyless \
  --out ./orca-gchat-profile.json
```

If a foreign Chat app already exists on a different topic in that project, the script refuses to overwrite it and exits non-zero without writing a Setup Profile. If `chatAppConfig` PATCH returns `403` or fails, the script prints the complete Google Cloud Console fallback checklist (including the classic publisher requirement) so you can finish the Chat app step manually before pairing.

### Terraform (Zero Private Keys in State)

Terraform provisions **GCP infrastructure only** (required APIs, explicit `gsuiteaddons.googleapis.com` service identity via `google-beta`, Pub/Sub topic, non-expiring pull subscription, runtime service account, and IAM bindings including `roles/serviceusage.serviceUsageConsumer` for keyless operators). **Terraform does NOT configure the Google Chat app itself** — you must complete the Chat app configuration **before** importing the Setup Profile and pairing in Orca.

```sh
cd infra/terraform
terraform init
terraform apply \
  -var="project_id=example-gchat-project" \
  -var="project_number=123456789012" \
  -var="keyless_operator_email=operator@example.com"
  # Add -var="enable_classic_chat_publisher=true" if configuring a classic (non-Add-on) Chat app.

terraform output chat_app_console_checklist
terraform output -raw setup_profile_json > orca-gchat-profile.json
```

**Required before pairing**:
1. Configure the Google Chat app in Google Cloud Console using the exact values from `terraform output chat_app_console_checklist` (`console_url`, `app_display_name`, `pubsub_topic`, `addon_publisher`, and `classic_publisher` if using a classic Chat app) — **or** run `./scripts/provision-gchat.sh` against the same project/topic to configure GA `chatAppConfig` automatically.
2. Ensure the operator (and any teammates who need to message the app) is listed under the Chat app's Visibility / Test users in Google Cloud Console.
3. In Orca, expand **Use existing setup or admin profile**, enter the path to `orca-gchat-profile.json`, click **Import**, and pair your first Space or DM.
   - If you left `keyless_operator_email` empty (emitting `authMode: "sa-key"`), the Setup Profile contains no private key; supply a credential in Orca (create a key, choose a key file, or switch to keyless) before pairing.

---

## 4. Migrating from `himmes` (Paused Import)

Expand **Use existing setup or admin profile** and enter `~/.himmes/config.toml`. Only `[chat]` fields (`project`, `subscription`, `space`, `sa_key`) are read; unrelated sections such as `[alerts]` / `alert_webhook` are skipped. The imported connection always starts **Paused**.

Choose one mode before resuming:
- **Coexist safely (Recommended)**: Creates an independent non-expiring pull subscription (`orca-gchat-coexist-sub`) on the same topic so disjoint Spaces run side-by-side without stealing `himmes` events. Click **Sign in to Google Cloud** if prompted.
- **Take over from himmes**: Stop the `himmes` listener and disable its auto-restart first, tick the confirmation box, then click **Take over & resume**. To roll back, pause/disconnect Orca BEFORE restarting `himmes`.

---

## 5. Tunnel-Free Proactive Posts (Paired Item Outbox)

Bots on local or paired remote servers can open Google Chat threads or post interactive cards without any loopback HTTP tunnel by commenting on an Orca Bot item **from their own bot chat** (matching `item.chatId` when set) with a fenced `orca-gchat-outbox-v1` block targeting a paired `spaceName`.

### Teaching Bots Their Paired Space IDs

Because the connector keeps user prompts verbatim and does not inject route tables into inbound messages, give a bot its approved destination `spaceName`s (from the **Google Chat** panel's **Paired chats** list) and the `orca-gchat-outbox-v1` schema in the bot's own instructions/memory (e.g. a small table mapping human Space names like `Bot - Test` to `spaces/...`). Unpaired `spaceName`s, owner-authored comments, duplicate `opId`s, and cross-route session rebindings are automatically refused by the poller.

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

- Open Connection settings (gear icon) and click **Disconnect @<App Name>** (for example, **Disconnect @Orca Helper**) to stop the listener, remove local routes/threads/dedup state, and delete plugin-owned `sa:<connectionId>` entries from Orca's OS keyring.
- Google Cloud resources (project, topic, subscription, Chat app, and any imported/shared SA keys) remain intact until you revoke or remove them in GCP.
