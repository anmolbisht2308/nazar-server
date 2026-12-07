#!/usr/bin/env bash
# Deploy the Nazar API to Google Cloud Run (Mumbai). Safe to re-run.
#
#   PROJECT_ID=nukkad-city WEB_ORIGIN=https://nazar.example.com ./deploy/gcp.sh
#
# Free-tier shape: scales to zero, one instance at most, CPU only while answering a request.
# No secrets, no paid APIs. Prices come from Yahoo Finance's free chart endpoint.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -f deploy/.env.deploy ]; then set -a; . deploy/.env.deploy; set +a; fi

: "${PROJECT_ID:?Set PROJECT_ID (your GCP project ID)}"
REGION="${REGION:-asia-south1}"
SERVICE="${SERVICE:-nazar-api}"
WEB_ORIGIN="${WEB_ORIGIN:-http://localhost:5173}"
RUN_SA="${SERVICE}@${PROJECT_ID}.iam.gserviceaccount.com"

step() { printf '\n\033[1;33m▶ %s\033[0m\n' "$*"; }

gcloud config set project "$PROJECT_ID" >/dev/null
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
BUILD_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

step "Enabling APIs"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

step "Service account the API runs as (no roles: it only calls Yahoo)"
gcloud iam service-accounts describe "$RUN_SA" >/dev/null 2>&1 || gcloud iam service-accounts create "$SERVICE" --display-name "Nazar API (Cloud Run)"
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$BUILD_SA" --role roles/run.builder --condition None >/dev/null

step "Building and deploying $SERVICE to Cloud Run ($REGION)"
gcloud run deploy "$SERVICE" --source . --region "$REGION" --allow-unauthenticated \
  --service-account "$RUN_SA" \
  --set-env-vars "^@^NODE_ENV=production@WEB_ORIGIN=$WEB_ORIGIN" \
  --memory 512Mi --cpu 1 --min-instances 0 --max-instances 1 --concurrency 80 --timeout 60 --cpu-throttling

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)')"
step "Health check"
curl -fsS "$URL/health" && echo
printf '\n\033[1;32m✓ API live at %s\033[0m\n' "$URL"
