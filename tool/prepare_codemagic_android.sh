#!/usr/bin/env bash
# Use as a pre-build step on the selected Codemagic Android workflow.
set -euo pipefail
set +x
umask 077
cd "$(dirname "$0")/.."
: "${CM_BUILD_ID:?Run this on Codemagic}"
: "${CM_KEYSTORE_PATH:?Select the existing GoodLift upload keystore}"
: "${CM_KEYSTORE_PASSWORD:?Supply the existing store via Android code signing}"
: "${CM_KEY_ALIAS:?Select the existing alias}"
[[ "$CM_KEY_ALIAS" == upload ]] || { echo 'Expected the established upload alias.' >&2; exit 1; }

# Verify the public certificate before giving Gradle access to the key.
fingerprint=$(keytool -exportcert -keystore "$CM_KEYSTORE_PATH" -alias "$CM_KEY_ALIAS" \
  -storepass:env CM_KEYSTORE_PASSWORD | shasum -a 256 | awk '{print $1}')
expected=ba208d41bb7616d1d46a2ba3eaf618857260982cb765fe845c5a382c2051a449
[[ "$fingerprint" == "$expected" ]] || { echo 'Wrong GoodLift upload certificate.' >&2; exit 1; }
if ! keytool -J-Duser.language=en -J-Duser.country=US -list -v \
  -keystore "$CM_KEYSTORE_PATH" -alias "$CM_KEY_ALIAS" -storepass:env CM_KEYSTORE_PASSWORD |
  awk '/^Entry type: PrivateKeyEntry$/ {found=1} END {exit !found}'; then
  echo 'The approved upload certificate is present but has no usable private-key entry.' >&2
  exit 1
fi
destination=android/app/goodlift-upload-keystore.jks
if ! [[ "$CM_KEYSTORE_PATH" -ef "$destination" ]]; then
  install -m 600 "$CM_KEYSTORE_PATH" "$destination"
fi

config=android/app/google-services.json
if [[ ! -s "$config" ]]; then
  : "${GOODLIFT_GOOGLE_SERVICES_JSON:?The Android Firebase client configuration is missing}"
  printf '%s' "$GOODLIFT_GOOGLE_SERVICES_JSON" > "$config"
fi
python3 - <<'PY'
import json
from pathlib import Path

settings = json.loads(Path("android/app/google-services.json").read_text())
clients = [c["client_info"]["mobilesdk_app_id"] for c in settings["client"]
           if c["client_info"]["android_client_info"]["package_name"] == "com.goodlift.razorsedge"]
if settings["project_info"]["project_id"] != "goodlift-us-storage" or clients != ["1:659564418928:android:d21ae3148bf008d3b4a1b5"]:
    raise SystemExit("Firebase configuration does not match the registered GoodLift Android app.")
PY
echo 'Matched the GoodLift upload certificate and Firebase Android client.'
