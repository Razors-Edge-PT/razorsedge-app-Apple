"""Check a signed App Store IPA on macOS against the selected Apple release."""
import argparse
import datetime as dt
import hashlib
import plistlib
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUNDLE = "com.goodlift.razorsedge"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def verify(ipa, team, version, build, certificate_sha256):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["ditto", "-x", "-k", ipa, root], check=True)
        apps = list((root / "Payload").glob("*.app"))
        require(len(apps) == 1, "Expected one app in Payload.")
        app = apps[0]
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
        ent = plistlib.loads(subprocess.check_output(
            ["codesign", "-d", "--entitlements", ":-", app]))
        profile = plistlib.loads(subprocess.check_output(
            ["security", "cms", "-D", "-i", app / "embedded.mobileprovision"]))
        info = plistlib.loads((app / "Info.plist").read_bytes())
        firebase = plistlib.loads((app / "GoogleService-Info.plist").read_bytes())
        source = plistlib.loads((ROOT / "ios/Runner/GoogleService-Info.plist").read_bytes())
        require(firebase == source and firebase["PROJECT_ID"] == "goodlift-us-storage"
                and firebase["BUNDLE_ID"] == BUNDLE, "Wrong Firebase configuration.")
        require(info["CFBundleIdentifier"] == BUNDLE, "Wrong bundle identifier.")
        require((info["CFBundleShortVersionString"], info["CFBundleVersion"]) == (version, build),
                "IPA version/build differs from the approved Apple values.")
        require("remote-notification" in info.get("UIBackgroundModes", []), "Missing background push.")
        require(profile["ExpirationDate"].replace(tzinfo=dt.timezone.utc) > dt.datetime.now(dt.timezone.utc),
                "Expired provisioning profile.")
        require(profile["TeamIdentifier"] == [team], "Wrong provisioning team.")
        require(not profile.get("ProvisionsAllDevices") and "ProvisionedDevices" not in profile,
                "Expected an App Store distribution profile.")
        permitted = profile["Entitlements"]
        require(permitted.get("beta-reports-active") is True, "Profile does not enable TestFlight.")
        app_ids = {p + "." + BUNDLE for p in profile["ApplicationIdentifierPrefix"]}
        for rights in (permitted, ent):
            require(rights.get("com.apple.developer.team-identifier") == team, "Wrong signing team.")
            require(rights.get("application-identifier") in app_ids
                    and rights["application-identifier"] == ent.get("application-identifier"),
                    "App ID differs from the registered bundle.")
            require(rights.get("aps-environment") == "production", "Missing production push.")
            require(not rights.get("get-task-allow"), "Development debugging is enabled.")
        require("Default" in ent.get("com.apple.developer.applesignin", []), "Missing Apple sign-in.")
        subprocess.run(["codesign", "-d", "--extract-certificates", app], cwd=root, check=True)
        cert = root / "codesign0"
        cert_der = cert.read_bytes()
        require(cert_der in profile["DeveloperCertificates"],
                "Signing certificate is absent from the provisioning profile.")
        fingerprint = hashlib.sha256(cert_der).hexdigest()
        require(fingerprint == certificate_sha256.replace(":", "").lower(),
                "IPA signer differs from the existing approved distribution certificate.")
        subprocess.run(["openssl", "x509", "-inform", "DER", "-in", cert, "-noout", "-checkend", "0"],
                       check=True)
    digest = hashlib.sha256()
    with ipa.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    print(f"Verified {BUNDLE} {version} ({build}), SHA-256 {digest.hexdigest()}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ipa", type=Path)
    parser.add_argument("--team", required=True, help="Apple Developer Team ID from the existing integration")
    parser.add_argument("--version", required=True, help="Confirmed iOS marketing version")
    parser.add_argument("--build", required=True, help="Confirmed unused iOS build number")
    parser.add_argument("--certificate-sha256", required=True,
                        help="SHA-256 of the existing Apple distribution certificate in DER format")
    args = parser.parse_args()
    verify(args.ipa.resolve(), args.team, args.version, args.build, args.certificate_sha256)
