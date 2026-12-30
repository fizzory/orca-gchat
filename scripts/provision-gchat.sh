#!/usr/bin/env bash
set -euo pipefail

# Provision Google Chat Pub/Sub infrastructure and GA chatAppConfig with ZERO private keys printed.
# Usage:
#   ./scripts/provision-gchat.sh \
#     --project <PROJECT_ID> \
#     --account <ADMIN_EMAIL> \
#     [--operator <OPERATOR_EMAIL>] \
#     [--name "Orca Helper"] \
#     [--topic orca-gchat-events] \
#     [--subscription orca-gchat-sub] \
#     [--sa-name orca-gchat-bot] \
#     [--auth-mode keyless|sa-key] \
#     [--classic-publisher] \
#     [--out ./orca-gchat-profile.json]

export CLOUDSDK_CORE_DISABLE_PROMPTS=1

PROJECT_ID=""
ACCOUNT=""
OPERATOR=""
APP_NAME="Orca Helper"
TOPIC_ID="orca-gchat-events"
SUB_ID="orca-gchat-sub"
SA_NAME="orca-gchat-bot"
OUT_FILE="./orca-gchat-profile.json"
AUTH_MODE="keyless"
CLASSIC_PUBLISHER=false

usage() {
  cat >&2 <<'EOF'
Usage: ./scripts/provision-gchat.sh --project <PROJECT_ID> --account <ADMIN_EMAIL> [options]

Options:
  --project <PROJECT_ID>        Dedicated Google Cloud project ID (required)
  --account <ADMIN_EMAIL>       Signed-in gcloud admin account running provisioning (required)
  --operator <OPERATOR_EMAIL>   Runtime connector operator granted keyless IAM roles and Chat test-user access
                                (defaults to --account when omitted)
  --name <APP_NAME>             Google Chat app display name, 3-25 chars (default: "Orca Helper")
  --topic <TOPIC_ID>            Pub/Sub topic ID (default: orca-gchat-events)
  --subscription <SUB_ID>       Pub/Sub pull subscription ID (default: orca-gchat-sub)
  --sa-name <SA_NAME>           Runtime service account ID (default: orca-gchat-bot)
  --auth-mode <keyless|sa-key>  Runtime auth mode recorded in the Setup Profile (default: keyless)
  --classic-publisher           Also grant roles/pubsub.publisher on the topic to
                                chat-api-push@system.gserviceaccount.com (for classic non-Add-on Chat apps)
  --out <FILE>                  Output path for credential-free Setup Profile JSON
                                (default: ./orca-gchat-profile.json)
  -h, --help                    Show this help message
EOF
}

require_arg() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    echo "Error: $1 requires a non-empty value." >&2
    usage
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) require_arg "$@"; PROJECT_ID="$2"; shift 2 ;;
    --account) require_arg "$@"; ACCOUNT="$2"; shift 2 ;;
    --operator) require_arg "$@"; OPERATOR="$2"; shift 2 ;;
    --name) require_arg "$@"; APP_NAME="$2"; shift 2 ;;
    --topic) require_arg "$@"; TOPIC_ID="$2"; shift 2 ;;
    --subscription) require_arg "$@"; SUB_ID="$2"; shift 2 ;;
    --sa-name) require_arg "$@"; SA_NAME="$2"; shift 2 ;;
    --auth-mode) require_arg "$@"; AUTH_MODE="$2"; shift 2 ;;
    --classic-publisher) CLASSIC_PUBLISHER=true; shift 1 ;;
    --out) require_arg "$@"; OUT_FILE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown flag: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$PROJECT_ID" || -z "$ACCOUNT" ]]; then
  usage
  exit 1
fi

if [[ "$AUTH_MODE" != "keyless" && "$AUTH_MODE" != "sa-key" ]]; then
  echo "Error: --auth-mode must be 'keyless' or 'sa-key' (got: $AUTH_MODE)." >&2
  exit 1
fi

if [[ -z "$OPERATOR" ]]; then
  OPERATOR="$ACCOUNT"
  echo "Note: --operator was omitted; defaulting keyless IAM grants and Chat app test user to --account (${ACCOUNT}). Pass --operator <email> when provisioning on behalf of another operator."
fi

JSON_RUNTIME=""
if command -v python3 >/dev/null 2>&1; then
  JSON_RUNTIME="python3"
elif command -v node >/dev/null 2>&1; then
  JSON_RUNTIME="node"
else
  echo "Error: python3 or node is required for safe JSON encoding and parsing." >&2
  exit 1
fi

principal_member() {
  local email="$1"
  if [[ "$email" == *.gserviceaccount.com ]]; then
    printf 'serviceAccount:%s' "$email"
  else
    printf 'user:%s' "$email"
  fi
}

json_inspect_chat_config() {
  local resp_file="$1"
  local expected_topic="$2"
  if [[ "$JSON_RUNTIME" == "python3" ]]; then
    RESP_FILE="$resp_file" EXPECTED_TOPIC="$expected_topic" python3 -c '
import json, os, sys
try:
    with open(os.environ["RESP_FILE"], "r", encoding="utf-8") as fh:
        raw = fh.read().strip()
    data = json.loads(raw) if raw else {}
except Exception as exc:
    sys.stderr.write(f"Failed to parse chatAppConfig response JSON: {exc}\n")
    print("invalid-json")
    sys.exit(0)
if not isinstance(data, dict):
    print("invalid-json")
    sys.exit(0)
display = str(data.get("displayName") or "").strip()
ifc = data.get("interactiveFeatureConfig") if isinstance(data.get("interactiveFeatureConfig"), dict) else {}
conn = ifc.get("connectionConfig") if isinstance(ifc.get("connectionConfig"), dict) else {}
pubsub = conn.get("cloudPubSubEndpointConfig") if isinstance(conn.get("cloudPubSubEndpointConfig"), dict) else {}
topic = str(pubsub.get("topic") or "").strip()
if not display and not topic:
    print("empty")
elif topic == os.environ["EXPECTED_TOPIC"]:
    print("same-topic")
else:
    display_label = display or "(unnamed)"
    topic_label = topic or "(non-Pub/Sub or unset)"
    sys.stderr.write(
        f"Existing Chat app detected: displayName={display_label} topic={topic_label}\n"
    )
    print("foreign-app")
'
  else
    RESP_FILE="$resp_file" EXPECTED_TOPIC="$expected_topic" node -e '
const fs = require("node:fs");
let data;
try {
  const raw = fs.readFileSync(process.env.RESP_FILE, "utf8").trim();
  data = raw ? JSON.parse(raw) : {};
} catch (err) {
  process.stderr.write(`Failed to parse chatAppConfig response JSON: ${err.message}\n`);
  process.stdout.write("invalid-json\n");
  process.exit(0);
}
if (!data || typeof data !== "object" || Array.isArray(data)) {
  process.stdout.write("invalid-json\n");
  process.exit(0);
}
const display = String(data.displayName || "").trim();
const topic = String(
  data?.interactiveFeatureConfig?.connectionConfig?.cloudPubSubEndpointConfig?.topic || ""
).trim();
if (!display && !topic) {
  process.stdout.write("empty\n");
} else if (topic === process.env.EXPECTED_TOPIC) {
  process.stdout.write("same-topic\n");
} else {
  process.stderr.write(
    `Existing Chat app detected: displayName=${display || "(unnamed)"} topic=${topic || "(non-Pub/Sub or unset)"}\n`
  );
  process.stdout.write("foreign-app\n");
}
'
  fi
}

json_write_patch_body() {
  local dest_file="$1"
  if [[ "$JSON_RUNTIME" == "python3" ]]; then
    DEST_FILE="$dest_file" \
    PROJECT_NUMBER="$PROJECT_NUMBER" \
    APP_NAME="$APP_NAME" \
    OPERATOR="$OPERATOR" \
    TOPIC_PATH="$TOPIC_PATH" \
    python3 -c '
import json, os
payload = {
    "name": "projects/" + os.environ["PROJECT_NUMBER"] + "/chatAppConfig",
    "displayName": os.environ["APP_NAME"],
    "description": "Answers Orca bot requests in Google Chat",
    "state": "ACTIVE",
    "interactiveFeatureConfig": {
        "supportsMultiuserSpaces": True,
        "allowlistedTestingPrincipals": [os.environ["OPERATOR"]],
        "connectionConfig": {
            "cloudPubSubEndpointConfig": {
                "topic": os.environ["TOPIC_PATH"],
            }
        },
    },
}
with open(os.environ["DEST_FILE"], "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False)
'
  else
    DEST_FILE="$dest_file" \
    PROJECT_NUMBER="$PROJECT_NUMBER" \
    APP_NAME="$APP_NAME" \
    OPERATOR="$OPERATOR" \
    TOPIC_PATH="$TOPIC_PATH" \
    node -e '
const fs = require("node:fs");
const payload = {
  name: `projects/${process.env.PROJECT_NUMBER}/chatAppConfig`,
  displayName: process.env.APP_NAME,
  description: "Answers Orca bot requests in Google Chat",
  state: "ACTIVE",
  interactiveFeatureConfig: {
    supportsMultiuserSpaces: true,
    allowlistedTestingPrincipals: [process.env.OPERATOR],
    connectionConfig: {
      cloudPubSubEndpointConfig: {
        topic: process.env.TOPIC_PATH,
      },
    },
  },
};
fs.writeFileSync(process.env.DEST_FILE, JSON.stringify(payload), "utf8");
'
  fi
}

json_write_setup_profile() {
  local dest_file="$1"
  if [[ "$JSON_RUNTIME" == "python3" ]]; then
    DEST_FILE="$dest_file" \
    ISSUED_AT="$ISSUED_AT" \
    APP_NAME="$APP_NAME" \
    PROJECT_ID="$PROJECT_ID" \
    PROJECT_NUMBER="$PROJECT_NUMBER" \
    TOPIC_PATH="$TOPIC_PATH" \
    SUB_PATH="$SUB_PATH" \
    SA_EMAIL="$SA_EMAIL" \
    AUTH_MODE="$AUTH_MODE" \
    python3 -c '
import json, os
display = os.environ["APP_NAME"].lstrip("@")
payload = {
    "kind": "orca-gchat-setup-profile",
    "schemaVersion": 1,
    "issuedAt": os.environ["ISSUED_AT"],
    "appDisplayName": f"@{display}",
    "projectId": os.environ["PROJECT_ID"],
    "projectNumber": os.environ["PROJECT_NUMBER"],
    "topic": os.environ["TOPIC_PATH"],
    "subscription": os.environ["SUB_PATH"],
    "runtimeSaEmail": os.environ["SA_EMAIL"],
    "authMode": os.environ["AUTH_MODE"],
    "markupSyntax": "MARKUP_SYNTAX_MARKDOWN",
}
with open(os.environ["DEST_FILE"], "w", encoding="utf-8") as fh:
    json.dump(payload, fh, indent=2, ensure_ascii=False)
    fh.write("\n")
'
  else
    DEST_FILE="$dest_file" \
    ISSUED_AT="$ISSUED_AT" \
    APP_NAME="$APP_NAME" \
    PROJECT_ID="$PROJECT_ID" \
    PROJECT_NUMBER="$PROJECT_NUMBER" \
    TOPIC_PATH="$TOPIC_PATH" \
    SUB_PATH="$SUB_PATH" \
    SA_EMAIL="$SA_EMAIL" \
    AUTH_MODE="$AUTH_MODE" \
    node -e '
const fs = require("node:fs");
const display = process.env.APP_NAME.replace(/^@+/, "");
const payload = {
  kind: "orca-gchat-setup-profile",
  schemaVersion: 1,
  issuedAt: process.env.ISSUED_AT,
  appDisplayName: `@${display}`,
  projectId: process.env.PROJECT_ID,
  projectNumber: process.env.PROJECT_NUMBER,
  topic: process.env.TOPIC_PATH,
  subscription: process.env.SUB_PATH,
  runtimeSaEmail: process.env.SA_EMAIL,
  authMode: process.env.AUTH_MODE,
  markupSyntax: "MARKUP_SYNTAX_MARKDOWN",
};
fs.writeFileSync(process.env.DEST_FILE, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
'
  fi
}

print_console_checklist() {
  cat <<EOF

=== Google Cloud Console Fallback Checklist ===
Complete these values in Google Cloud Console before importing the Setup Profile and pairing in Orca:
  Console URL:        https://console.developers.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${PROJECT_ID}
  App name:           ${APP_NAME} (3-25 characters)
  Pub/Sub topic:      ${TOPIC_PATH}
  Add-on publisher:   serviceAccount:${PUBLISHER_SA} (granted on topic ${TOPIC_ID})
  Classic publisher:  serviceAccount:chat-api-push@system.gserviceaccount.com
EOF
  if [[ "$CLASSIC_PUBLISHER" == "true" ]]; then
    echo "                      (already granted roles/pubsub.publisher on topic ${TOPIC_ID})"
  else
    cat <<EOF
                      (required if configuring as a classic non-Add-on Chat app; re-run with --classic-publisher or run:
                       gcloud pubsub topics add-iam-policy-binding "${TOPIC_ID}" \\
                         --member="serviceAccount:chat-api-push@system.gserviceaccount.com" \\
                         --role="roles/pubsub.publisher" --project="${PROJECT_ID}" --account="${ACCOUNT}")
EOF
  fi
  cat <<EOF
  Runtime SA:         ${SA_EMAIL} (granted roles/pubsub.subscriber on subscription ${SUB_ID})
  Test user / access: ${OPERATOR} (add teammates or a Workspace group under Visibility / Test users so others can find the app)
===============================================

EOF
}

TMP_DIR="$(mktemp -d)"
chmod 700 "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

GET_RESP="${TMP_DIR}/get-chat-app.json"
PATCH_REQ="${TMP_DIR}/patch-chat-app-req.json"
PATCH_RESP="${TMP_DIR}/patch-chat-app-resp.json"

OPERATOR_MEMBER="$(principal_member "$OPERATOR")"

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --account="$ACCOUNT" --quiet --format='value(projectNumber)')"
echo "Project: $PROJECT_ID (#$PROJECT_NUMBER) · Admin: $ACCOUNT · Operator: $OPERATOR ($OPERATOR_MEMBER)"

gcloud services enable \
  chat.googleapis.com \
  pubsub.googleapis.com \
  gsuiteaddons.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  --project="$PROJECT_ID" --account="$ACCOUNT" --quiet

PUBLISHER_SA=""
for attempt in 1 2 3 4 5 6; do
  PUBLISHER_SA="$(gcloud workspace-add-ons get-authorization --project="$PROJECT_ID" --account="$ACCOUNT" --quiet --format='value(serviceAccountEmail)' 2>/dev/null || true)"
  if [[ -n "$PUBLISHER_SA" ]]; then
    break
  fi
  echo "Waiting for gsuiteaddons publisher agent (attempt $attempt/6)..."
  sleep $((attempt * 3))
done
if [[ -z "$PUBLISHER_SA" ]]; then
  echo "Error: could not resolve gsuiteaddons publisher service agent." >&2
  exit 1
fi

if ! gcloud pubsub topics describe "$TOPIC_ID" --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null 2>&1; then
  gcloud pubsub topics create "$TOPIC_ID" --project="$PROJECT_ID" --account="$ACCOUNT" --quiet
fi
gcloud pubsub topics add-iam-policy-binding "$TOPIC_ID" \
  --member="serviceAccount:${PUBLISHER_SA}" \
  --role="roles/pubsub.publisher" \
  --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null

if [[ "$CLASSIC_PUBLISHER" == "true" ]]; then
  gcloud pubsub topics add-iam-policy-binding "$TOPIC_ID" \
    --member="serviceAccount:chat-api-push@system.gserviceaccount.com" \
    --role="roles/pubsub.publisher" \
    --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null
  echo "Granted roles/pubsub.publisher to classic Chat app publisher (chat-api-push@system.gserviceaccount.com)."
fi

if ! gcloud pubsub subscriptions describe "$SUB_ID" --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null 2>&1; then
  gcloud pubsub subscriptions create "$SUB_ID" \
    --topic="$TOPIC_ID" --ack-deadline=60 --expiration-period=never \
    --project="$PROJECT_ID" --account="$ACCOUNT" --quiet
fi

SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" \
    --display-name="Orca Google Chat Bot" \
    --project="$PROJECT_ID" --account="$ACCOUNT" --quiet
fi
gcloud pubsub subscriptions add-iam-policy-binding "$SUB_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/pubsub.subscriber" \
  --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null

if [[ "$AUTH_MODE" == "keyless" ]]; then
  gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
    --member="$OPERATOR_MEMBER" \
    --role="roles/iam.serviceAccountTokenCreator" \
    --condition=None \
    --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="$OPERATOR_MEMBER" \
    --role="roles/serviceusage.serviceUsageConsumer" \
    --condition=None \
    --account="$ACCOUNT" --quiet >/dev/null
fi

TOPIC_PATH="projects/${PROJECT_ID}/topics/${TOPIC_ID}"
SUB_PATH="projects/${PROJECT_ID}/subscriptions/${SUB_ID}"
TOKEN="$(gcloud auth print-access-token --account="$ACCOUNT" --quiet)"
TOKEN="${TOKEN//$'\r'/}"
TOKEN="${TOKEN//$'\n'/}"

GET_URL="https://gsuiteaddons.googleapis.com/v1/projects/${PROJECT_NUMBER}/chatAppConfig?view=FULL"
PATCH_URL="https://gsuiteaddons.googleapis.com/v1/projects/${PROJECT_NUMBER}/chatAppConfig?updateMask=displayName,description,state,interactiveFeatureConfig"

set +e
GET_STATUS="$(
  printf 'header = "Authorization: Bearer %s"\nheader = "X-Goog-User-Project: %s"\n' \
    "$TOKEN" "$PROJECT_ID" \
  | curl -sS -K - -o "$GET_RESP" -w '%{http_code}' "$GET_URL"
)"
GET_CURL_RC=$?
set -e

CHAT_APP_STATUS="needs-console"
SHOULD_PATCH=false

if [[ "$GET_CURL_RC" -eq 0 && "$GET_STATUS" == "200" ]]; then
  INSPECT_STATE="$(json_inspect_chat_config "$GET_RESP" "$TOPIC_PATH")"
  case "$INSPECT_STATE" in
    same-topic)
      CHAT_APP_STATUS="reused-same-topic"
      echo "Notice: existing Google Chat app already targets ${TOPIC_PATH}; keeping existing configuration."
      ;;
    empty)
      SHOULD_PATCH=true
      ;;
    foreign-app)
      echo "Error: project ${PROJECT_ID} already has a Google Chat app configured for a different destination." >&2
      echo "Refusing to overwrite the existing Chat app and NOT writing ${OUT_FILE}." >&2
      exit 1
      ;;
    *)
      echo "Error: could not safely verify existing chatAppConfig JSON; refusing to overwrite and NOT writing ${OUT_FILE}." >&2
      exit 1
      ;;
  esac
elif [[ "$GET_CURL_RC" -eq 0 && "$GET_STATUS" == "404" ]]; then
  SHOULD_PATCH=true
else
  CHAT_APP_STATUS="needs-console"
  echo "Status: chatAppConfig GET failed (HTTP ${GET_STATUS:-000}, curl exit ${GET_CURL_RC}). Refusing to overwrite automatically; complete setup in Cloud Console."
  print_console_checklist
fi

if [[ "$SHOULD_PATCH" == "true" ]]; then
  json_write_patch_body "$PATCH_REQ"
  set +e
  PATCH_STATUS="$(
    printf 'header = "Authorization: Bearer %s"\nheader = "X-Goog-User-Project: %s"\nheader = "Content-Type: application/json"\n' \
      "$TOKEN" "$PROJECT_ID" \
    | curl -sS -K - -X PATCH --data-binary "@${PATCH_REQ}" -o "$PATCH_RESP" -w '%{http_code}' "$PATCH_URL"
  )"
  PATCH_CURL_RC=$?
  set -e

  if [[ "$PATCH_CURL_RC" -eq 0 && "$PATCH_STATUS" == 2* ]]; then
    CHAT_APP_STATUS="configured"
    echo "Configured GA chatAppConfig for @${APP_NAME} (test user: ${OPERATOR})."
  else
    CHAT_APP_STATUS="needs-console"
    echo "Status: chatAppConfig PATCH failed (HTTP ${PATCH_STATUS:-000}, curl exit ${PATCH_CURL_RC}). Pub/Sub and IAM resources are ready; complete the Chat app manually in Cloud Console."
    print_console_checklist
  fi
fi

ISSUED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
json_write_setup_profile "$OUT_FILE"

echo "Wrote credential-free Setup Profile to $OUT_FILE (chatAppStatus: $CHAT_APP_STATUS)"
if [[ "$CHAT_APP_STATUS" == "needs-console" ]]; then
  echo "ACTION REQUIRED: Finish the Google Cloud Console checklist above before importing $OUT_FILE and pairing in Orca."
fi
if [[ "$AUTH_MODE" == "sa-key" ]]; then
  echo "Note: Setup Profile uses authMode=sa-key with no private key exported. Supply a credential in Orca (create key, choose key file, or switch to keyless) before pairing."
fi
echo "Import this file in Orca's Google Chat sidebar panel. No private keys were printed or exported."
