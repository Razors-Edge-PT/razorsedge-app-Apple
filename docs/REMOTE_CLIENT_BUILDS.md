# GoodLift remote client builds

Use the same reviewed commit of draft PR #14 on both platforms. This procedure prepares Internal Testing and TestFlight artifacts. Production publication and the Firebase rollout each have their own approvals.

## Locate the existing app

1. In Codemagic, open **Applications** and select the account or team that owns `razorsedge-app-Apple`. If using **Builds**, clear the application, branch, status and date filters. Open the existing **Default Workflow**. The successful iOS build **#53** on main (29 November 2026, artifact `localtest222.ipa`) identifies the application. [Historical build](https://codemagic.io/app/696ebadfd0ffcad02cec1b8f/build/6b0bebd69491bc1049730b40)
2. Inspect #53's build settings and the current workflow in the editor. Record the build machine, actual Xcode/Flutter versions, scripts, export settings, signing method and publish triggers. Check team integrations and existing signing identities. The repository has no `codemagic.yaml` or tracked Podfile. Preserve working dependency setup and any project-specific hooks. If the workflow adds the Firebase plist to Runner resources, use the single resource now tracked in the project.
3. Check the owning account’s **Billing** or usage, eligible machine, remaining minutes and maximum build duration. Use a manual run with enough included minutes to cover the entire timeout, including other queued work. A personal plan currently includes macOS M2 minutes. Team, Linux and other machine pricing differs. If a zero-additional-cost run cannot be established, record the maximum quoted cost and await approval. [Codemagic pricing](https://docs.codemagic.io/billing/pricing/)
4. Reuse the workflow in place if per-run options isolate the build from main and disable publication. If those controls are saved globally, duplicate the existing workflow in the **same** application for manual qualification and keep its successful settings. Disable automatic push/PR builds and store publishing on the qualification workflow. Select only the required platform per run.
5. Select branch `fix/buddy-hub-all-time`, copy the full reviewed PR head to `GOODLIFT_CLIENT_SHA`, and run the following guard immediately after checkout. Require the same SHA in both build logs. Preserve established build arguments and signing hooks except version arguments that conflict with the verified store values.

```bash
set -eu
test "$(git rev-parse HEAD)" = "${GOODLIFT_CLIENT_SHA:?Set the reviewed 40-character commit}"
git diff --exit-code HEAD
flutter --version
flutter pub get --enforce-lockfile
git diff --exit-code -- pubspec.lock
```

## Android Internal Testing

Google Play **Test and release → App bundle explorer** showed the highest uploaded code as `132`, active in Internal Testing as `1.7.62`. The PR reconciles that shipped pubspec increment separately and sets `1.7.63+133`. Recheck all uploaded versions immediately before building. If 133 has been used, change the pubspec to the next unused version code on the PR and qualify that head on both platforms.

- Select the existing upload keystore and alias `upload` in Android code signing. Match its public SHA-256 against Play Console **App integrity → App signing → Upload key certificate**. The expected SHA-256 is `BA:20:8D:41:BB:76:16:D1:D4:6A:2B:A3:EA:F6:18:85:72:60:98:2C:B7:65:FE:84:5C:5A:38:2C:20:51:A4:49`. The Play app-signing certificate and Aurelian caller certificate serve different identities. If the upload keystore is missing, the owner can import the original from an existing secure backup through Codemagic's signing interface, or wait for access to its original machine. The public certificate and a previously signed AAB cannot sign a new build.
- Use the existing Android Firebase configuration for `com.goodlift.razorsedge`. If its existing hook already stages `android/app/google-services.json`, retain it. Otherwise store the original registered Android client JSON as the secret `GOODLIFT_GOOGLE_SERVICES_JSON` in the provider UI. Firebase Project settings → General → Your apps supplies it. This file is a mobile client configuration. A service-account key is inappropriate here.
- Set the pre-build step to `bash tool/prepare_codemagic_android.sh`. It checks the upload fingerprint, private-key entry, project, app ID and package before the release build. Use the workflow's AAB/release build once, equivalent to `flutter build appbundle --release`. Leave Play publishing disabled.
- The verification machine needs PowerShell 7, Android SDK build-tools with native `dexdump`, JDK `keytool`/`jarsigner`, and Google `bundletool` on PATH. A JAR install can expose `bundletool` through a wrapper calling `java -jar /absolute/path/to/bundletool-all.jar "$@"`. Set `ANDROID_HOME` to the installed SDK. Verify the final downloaded AAB if the workflow signs or transforms it after a post-build hook.

```bash
pwsh -NoProfile -File tool/verify_release_aab.ps1 \
  -Aab build/app/outputs/bundle/release/app-release.aab -VerifyManifest
```

Require exit zero and `RELEASE AAB VERIFIED`. Record its exact source SHA, build URL, byte length, SHA-256, manifest package/version, DEX release mode and version, Aurelian caller allowlist, signature and upload-cert result. On Ruby's Mac, run `shasum -a 256 /path/to/app-release.aab` and match the recorded digest before Richard uploads that file through **Testing → Internal testing**. Verify the release appears there. Never use a diagnostic, debug or differently signed bundle.

The verifier was exercised on the original Play **132** AAB. It passed with 267,724,307 bytes and SHA-256 `432b9c3b9ccae77afd097a2103ea0b510077af035271cd75fe381e796e850a2d` and rejected the same file against version 133. The compiled allowed Aurelian caller was `8e8d2fe3065691c3bbb57485fa3bc9ebde1f9052367201df7c36d9dd13bea763`. A new build gets its own report and runtime Aurelian test.

## iOS TestFlight

1. In App Store Connect open **Apps → GoodLift → Distribution**, then **TestFlight → iOS → Build Uploads**. Expand earlier uploads and check processing, expired, internal and other version trains. Record the highest marketing version and build. The owner saw `1.8.2` Ready for Distribution. Select `1.8.3` if it is still the next compatible version. Select an unused Apple build number greater than the observed uploads, preserving the established numbering scheme. Codemagic job #53 and Android versionCode 133 do not establish the Apple build number. [Apple build uploads](https://developer.apple.com/help/app-store-connect/manage-builds/view-builds-and-metadata/)
2. Inspect the **existing** App Store Connect integration in the owning Codemagic team, Apple Developer team ID, App Store distribution certificate expiry and matching App Store profile for `com.goodlift.razorsedge`. Check push and Sign in with Apple and that the profile contains the selected certificate. Obtain its public SHA-256 from the existing certificate in Keychain Access, or from a public DER `.cer` using `openssl x509 -inform DER -in distribution.cer -noout -fingerprint -sha256`. Use an existing fetch-only identity or matching saved profile/certificate. If the workflow would register a device, create, renew, revoke or replace a signing asset, pause for the owner.
3. In the existing iOS release build settings explicitly pass `--build-name=<confirmed Apple version> --build-number=<confirmed Apple build>` to Flutter. Keep the existing App Store export options, schemes, dependency hooks and signing setup. Check for scripts that set `PROJECT_BUILD_NUMBER`, rewrite the plist, or allow Xcode export to change the version. Supply the confirmed values once and verify the final IPA. The Android pubspec can retain its own version.
4. Download the signed IPA. On the macOS builder or Ruby's Mac, from the verified client checkout, supply the existing integration's public certificate fingerprint and Developer team ID. Use the actual artifact filename.

```bash
python3 tool/verify_testflight_ipa.py "$IPA" --team "$APPLE_TEAM_ID" \
  --version "$APPLE_VERSION" --build "$APPLE_BUILD" \
  --certificate-sha256 "$APPLE_CERT_SHA256"
```

The verifier checks the real signature, signing certificate, profile and expiry, embedded versions, production push entitlement, background delivery, Apple sign-in and bundled Firebase plist. Keep the IPA checksum with the build URL and source SHA. For an authorised TestFlight upload, use Transporter on the Mac with this verified IPA or the existing authenticated workflow only if verification precedes upload. Confirm processing in TestFlight and assign the authorised internal group. Keep public submission and automatic external distribution disabled. Verify launch, sign-in, push delivery and Buddies on an iOS device.

If Apple explicitly blocks this existing app's upload or testing for the Paid Applications agreement, the **Account Holder** opens **Business → Agreements → Paid Apps → View and Agree to Terms**, reviews and personally accepts the update if appropriate. Recheck its status and retry the specific blocked step. Defer unrelated notices. [Apple agreement instructions](https://developer.apple.com/help/app-store-connect/manage-agreements/sign-and-update-agreements/)

## Device evidence

On the corrected install, open the main header’s Buddies button → People. Compare a consenting athlete’s score with the All Time leaderboard to two decimals. Confirm descending order, username ties, the dash and placement for unavailable scores, avatars/handles, friendship controls and requests, search, Feed and Activity. Revisit the route and background/resume. With a second authorised device, verify withdrawal while the first is offline and reconnect/revisit without displaying a private cached score. Record the build and pass/fail by case. Keep screenshots, names and scores out of the public issue. Record second-device deferral and outstanding coach and Aurelian runtime checks separately under V04.
