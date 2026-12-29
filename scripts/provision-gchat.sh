#!/usr/bin/env bash
set -euo pipefail

# Provision Google Chat Pub/Sub infrastructure and GA chatAppConfig with ZERO private keys printed.
# Usage: ./scripts/provision-gchat.sh --project <PROJECT_ID> --account <EMAIL> [--name "Orca Helper"] [--out ./orca-gchat-profile.json]

export CLOUDSDK_CORE_DISABLE_PROMPTS=1

PROJECT_ID=""
ACCOUNT=""
APP_NAME="Orca Helper"
TOPIC_ID="orca-gchat-events"
SUB_ID="orca-gchat-sub"
SA_NAME="orca-gchat-bot"
OUT_FILE="./orca-gchat-profile.json"
AUTH_MODE="keyless"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT_ID="$2"; shift 2 ;;
    --account) ACCOUNT="$2"; shift 2 ;;
    --name) APP_NAME="$2"; shift 2 ;;
    --topic) TOPIC_ID="$2"; shift 2 ;;
    --subscription) SUB_ID="$2"; shift 2 ;;
    --sa-name) SA_NAME="$2"; shift 2 ;;
    --auth-mode) AUTH_MODE="$2"; shift 2 ;;
    --out) OUT_FILE="$2"; shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$PROJECT_ID" || -z "$ACCOUNT" ]]; then
  echo "Usage: $0 --project <PROJECT_ID> --account <EMAIL> [--name \"Orca Helper\"] [--auth-mode keyless|sa-key] [--out profile.json]" >&2
  exit 1
fi

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --account="$ACCOUNT" --quiet --format='value(projectNumber)')"
echo "Project: $PROJECT_ID (#$PROJECT_NUMBER) · Account: $ACCOUNT"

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

if ! gcloud pubsub subscriptions describe "$SUB_ID" --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null 2>&1; then
  gcloud pubsub subscriptions create "$SUB_ID" \
    --topic="$TOPIC_ID" --ack-deadline=60 \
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
    --member="user:${ACCOUNT}" \
    --role="roles/iam.serviceAccountTokenCreator" \
    --project="$PROJECT_ID" --account="$ACCOUNT" --quiet >/dev/null
fi

TOPIC_PATH="projects/${PROJECT_ID}/topics/${TOPIC_ID}"
SUB_PATH="projects/${PROJECT_ID}/subscriptions/${SUB_ID}"
TOKEN="$(gcloud auth print-access-token --account="$ACCOUNT" --quiet)"

CURRENT_CFG="$(curl -fsS \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "X-Goog-User-Project: ${PROJECT_ID}" \
  "https://gsuiteaddons.googleapis.com/v1/projects/${PROJECT_NUMBER}/chatAppConfig?view=FULL")"

if echo "$CURRENT_CFG" | grep -q '"displayName"'; then
  echo "Notice: project already has an existing Chat app; refusing to overwrite automatically."
else
  PATCH_BODY="{\"name\":\"projects/${PROJECT_NUMBER}/chatAppConfig\",\"displayName\":\"${APP_NAME}\",\"description\":\"Answers Orca bot requests in Google Chat\",\"state\":\"ACTIVE\",\"interactiveFeatureConfig\":{\"supportsMultiuserSpaces\":true,\"allowlistedTestingPrincipals\":[\"${ACCOUNT}\"],\"connectionConfig\":{\"cloudPubSubEndpointConfig\":{\"topic\":\"${TOPIC_PATH}\"}}}}"
  curl -fsS -X PATCH \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "X-Goog-User-Project: ${PROJECT_ID}" \
    -H "Content-Type: application/json" \
    -d "$PATCH_BODY" \
    "https://gsuiteaddons.googleapis.com/v1/projects/${PROJECT_NUMBER}/chatAppConfig?updateMask=displayName,description,state,interactiveFeatureConfig" >/dev/null
  echo "Configured GA chatAppConfig for @${APP_NAME}."
fi

ISSUED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{\n  "kind": "orca-gchat-setup-profile",\n  "schemaVersion": 1,\n  "issuedAt": "%s",\n  "appDisplayName": "@%s",\n  "projectId": "%s",\n  "projectNumber": "%s",\n  "topic": "%s",\n  "subscription": "%s",\n  "runtimeSaEmail": "%s",\n  "authMode": "%s",\n  "markupSyntax": "MARKUP_SYNTAX_MARKDOWN"\n}\n' \
  "$ISSUED_AT" "$APP_NAME" "$PROJECT_ID" "$PROJECT_NUMBER" "$TOPIC_PATH" "$SUB_PATH" "$SA_EMAIL" "$AUTH_MODE" > "$OUT_FILE"

echo "Wrote credential-free Setup Profile to $OUT_FILE"
echo "Import this file in Orca's Google Chat sidebar panel. No private keys were printed or exported."
