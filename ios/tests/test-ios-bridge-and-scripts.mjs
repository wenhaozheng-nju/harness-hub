import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const IOS_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const versionConfig = fs.readFileSync(path.join(IOS_DIR, "AppVersion.xcconfig"), "utf8");
const version = versionConfig.match(/^MARKETING_VERSION = (.+)$/m)[1];
const build = versionConfig.match(/^CURRENT_PROJECT_VERSION = (.+)$/m)[1];
const resolvedPlist = fs.readFileSync(path.join(IOS_DIR, "Resources", "Info.plist"), "utf8")
  .replace("$(MARKETING_VERSION)", version)
  .replace("$(CURRENT_PROJECT_VERSION)", build)
  .replace("$(PRODUCT_BUNDLE_IDENTIFIER)", "io.harnesshub.ios");

test("Pure native iOS architecture enforces zero WKWebView / WebWorkbenchView remnants", () => {
  assert.equal(
    fs.existsSync(path.join(IOS_DIR, "Sources", "HarnessHubApp", "WebWorkbenchView.swift")),
    false,
    "WebWorkbenchView.swift must remain removed"
  );
  assert.equal(
    fs.existsSync(path.join(IOS_DIR, "Sources", "HarnessHubCore", "NativeBridgeUserScript.swift")),
    false,
    "NativeBridgeUserScript.swift must remain removed"
  );

  for (const sub of ["HarnessHubCore", "HarnessHubApp"]) {
    const dir = path.join(IOS_DIR, "Sources", sub);
    for (const entry of fs.readdirSync(dir).filter((f) => f.endsWith(".swift"))) {
      const content = fs.readFileSync(path.join(dir, entry), "utf8");
      assert.equal(/\bimport\s+WebKit\b/.test(content), false, `${entry} must not import WebKit`);
      assert.equal(/\bWKWebView\b/.test(content), false, `${entry} must not reference WKWebView`);
    }
  }
});

test("iOS voice input Info.plist permissions and Xcode project registration are complete", () => {
  const plist = fs.readFileSync(path.join(IOS_DIR, "Resources", "Info.plist"), "utf8");
  assert.match(plist, /<key>NSMicrophoneUsageDescription<\/key>\s*<string>[^<]+<\/string>/);
  assert.match(plist, /<key>NSSpeechRecognitionUsageDescription<\/key>\s*<string>[^<]+<\/string>/);

  const pbxproj = fs.readFileSync(path.join(IOS_DIR, "HarnessHubIOS.xcodeproj", "project.pbxproj"), "utf8");
  assert.ok(pbxproj.includes("VoiceInputModels.swift"), "project.pbxproj must include VoiceInputModels.swift");
  assert.ok(pbxproj.includes("NativeVoiceInput.swift"), "project.pbxproj must include NativeVoiceInput.swift");

  const sessionView = fs.readFileSync(path.join(IOS_DIR, "Sources", "HarnessHubApp", "NativeSessionConsoleView.swift"), "utf8");
  const assistantView = fs.readFileSync(path.join(IOS_DIR, "Sources", "HarnessHubApp", "UnifiedAssistantAndDiffViews.swift"), "utf8");
  const launchpadView = fs.readFileSync(path.join(IOS_DIR, "Sources", "HarnessHubApp", "LaunchpadSheetView.swift"), "utf8");
  assert.ok(sessionView.includes("HubVoiceInputController"), "Session composer must wire HubVoiceInputController");
  assert.ok(assistantView.includes("HubVoiceInputController"), "Assistant composer must wire HubVoiceInputController");
  assert.ok(launchpadView.includes("HubVoiceInputController"), "Launchpad composer must wire HubVoiceInputController");
});

test("an application build stops before packaging when the native release regression fails", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "hh-ios-release-regression-"));
  try {
    const scripts = path.join(tree, "scripts");
    const artifacts = path.join(tree, "artifacts");
    fs.mkdirSync(scripts);
    fs.copyFileSync(path.join(IOS_DIR, "AppVersion.xcconfig"), path.join(tree, "AppVersion.xcconfig"));
    const exporter = path.join(scripts, "export-ipa.sh");
    fs.copyFileSync(path.join(IOS_DIR, "scripts", "export-ipa.sh"), exporter);
    fs.writeFileSync(path.join(scripts, "verify-native-release.sh"), 'echo "fixture-native-regression-failed"; exit 42\n');

    assert.throws(() => execFileSync("/bin/bash", [exporter, "--artifact-dir", artifacts], { stdio: "pipe" }),
      (error) => error.status === 42 && String(error.stdout).includes("fixture-native-regression-failed"));
    assert.deepEqual(fs.readdirSync(path.join(artifacts, "out")), []);
    const [log] = fs.readdirSync(path.join(artifacts, "logs"));
    assert.match(fs.readFileSync(path.join(artifacts, "logs", log), "utf8"), /fixture-native-regression-failed/);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test("export-ipa.sh + renew-personal-team.sh + install-renew-launchd.sh end-to-end sandboxed verification", () => {
  const artifactBase = path.join(
    os.homedir(),
    ".local",
    "share",
    "codex",
    "task-artifacts",
    "2026-12-24",
    "hh-ios-redesign",
    `node-test-${process.pid}`
  );
  fs.mkdirSync(artifactBase, { recursive: true });

  try {
    // 1. Prepare mock iOS .app bundle to verify IPA packaging & atomic iCloud sync
    const mockAppDir = path.join(artifactBase, "MockBuild", "HarnessHub.app");
    fs.mkdirSync(mockAppDir, { recursive: true });
    const mockPlist = path.join(mockAppDir, "Info.plist");
    fs.writeFileSync(mockPlist, resolvedPlist);
    fs.writeFileSync(path.join(mockAppDir, "HarnessHub"), "mock-arm64-macho-placeholder");

    const fakeICloudRoot = path.join(artifactBase, "FakeICloudRoot", "HarnessHub-iOS");
    fs.mkdirSync(path.dirname(fakeICloudRoot), { recursive: true });

    const exportArgs = [
        path.join(IOS_DIR, "scripts", "export-ipa.sh"),
        "--mode",
        "unsigned",
        "--app-bundle",
        mockAppDir,
        "--artifact-dir",
        path.join(artifactBase, "export-work"),
        "--icloud-dir",
        fakeICloudRoot,
    ];
    const exportIPA = () => execFileSync("/bin/bash", exportArgs, { stdio: "pipe" });
    exportIPA();

    const syncedIpa = path.join(fakeICloudRoot, "HarnessHub.ipa");
    const syncedManifest = path.join(fakeICloudRoot, "HarnessHub.manifest.json");
    assert.ok(fs.existsSync(syncedIpa), "HarnessHub.ipa synced to target iCloud folder");
    assert.ok(fs.existsSync(syncedManifest), "HarnessHub.manifest.json synced to target iCloud folder");

    const leftoverTmp = fs.readdirSync(fakeICloudRoot).filter((n) => n.includes(".tmp."));
    assert.equal(leftoverTmp.length, 0, "Zero temporary files left in iCloud folder");

    const manifest = JSON.parse(fs.readFileSync(syncedManifest, "utf8"));
    assert.equal(manifest.mode, "unsigned");
    assert.equal(manifest.version, version);
    assert.equal(manifest.build, build);
    assert.ok(manifest.nasPrimaryEndpoint.startsWith("http"), "Manifest includes nasPrimaryEndpoint from Info.plist");

    // Verify clean Payload structure and zero AppleDouble ._* entries
    const zipEntries = execFileSync("/usr/bin/unzip", ["-Z1", syncedIpa], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
    assert.ok(zipEntries.includes("Payload/HarnessHub.app/Info.plist"));
    assert.equal(zipEntries.some((e) => path.basename(e).startsWith("._")), false, "IPA must contain zero AppleDouble ._* files");
    const bundledPlist = execFileSync("/usr/bin/unzip", ["-p", syncedIpa, "Payload/HarnessHub.app/Info.plist"], { encoding: "utf8" });
    assert.equal(bundledPlist, resolvedPlist);

    fs.writeFileSync(mockPlist, resolvedPlist.replace(`<string>${build}</string>`, "<string>1</string>"));
    assert.throws(exportIPA, /AppVersion\.xcconfig/);
    fs.writeFileSync(mockPlist, resolvedPlist);
    const previousBuild = String(Number(build) - 1);
    const nextBuild = String(Number(build) + 1);
    const earlierVersion = "0.0.0";
    const laterVersion = version.replace(/\d+$/, (patch) => String(Number(patch) + 1));
    const originalIpa = fs.readFileSync(syncedIpa);
    for (const published of [
      { version, build: previousBuild },
      { version: earlierVersion, build },
      { version: laterVersion, build: previousBuild },
      { version: earlierVersion, build: nextBuild },
    ]) {
      const oldManifest = JSON.stringify({ ...manifest, ...published });
      fs.writeFileSync(syncedManifest, oldManifest);
      assert.throws(exportIPA, /Both marketing version and build number must increase/);
      assert.equal(fs.readFileSync(syncedManifest, "utf8"), oldManifest);
      assert.deepEqual(fs.readFileSync(syncedIpa), originalIpa);
    }

    // Existing releases can be repackaged, and new releases advance both values.
    fs.writeFileSync(syncedManifest, JSON.stringify(manifest));
    exportIPA();
    fs.writeFileSync(syncedManifest, JSON.stringify({ ...manifest, version: earlierVersion, build: previousBuild }));
    exportIPA();
    const published = JSON.parse(fs.readFileSync(syncedManifest, "utf8"));
    assert.equal(published.version, version);
    assert.equal(published.build, build);

    // 2. Test renew-personal-team.sh lock-state deferral & unlocked renewal state machine
    const binMocks = path.join(artifactBase, "mock-bins");
    fs.mkdirSync(binMocks, { recursive: true });
    const mockXcrun = path.join(binMocks, "mock-xcrun.sh");
    const mockXcodebuild = path.join(binMocks, "mock-xcodebuild.sh");

    fs.writeFileSync(
      mockXcrun,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--sdk" ]]; then echo "/Mock/iPhoneOS.sdk"; exit 0; fi
if [[ "\${1:-}" == "devicectl" && "\${2:-}" == "list" ]]; then
  cat > "\${5}" <<'JSON'
{"result":{"devices":[{"identifier":"00008130-0011223344556677","connectionProperties":{"pairingState":"paired","tunnelState":"connected","transportType":"localNetwork"}}]}}
JSON
  exit 0
fi
if [[ "\${1:-}" == "devicectl" && "\${2:-}" == "device" && "\${3:-}" == "info" && "\${4:-}" == "lockState" ]]; then
  if [[ "\${MOCK_LOCKED:-0}" == "1" ]]; then echo '{"result":{"passcodeRequired":true}}' > "\${8}"; else echo '{"result":{"passcodeRequired":false}}' > "\${8}"; fi
  exit 0
fi
if [[ "\${1:-}" == "devicectl" && "\${2:-}" == "device" && "\${3:-}" == "install" ]]; then
  echo "installed:\${7}" > "${artifactBase}/installed-marker.txt"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    const resolvedPlistFixture = path.join(artifactBase, "ResolvedInfo.plist");
    fs.writeFileSync(resolvedPlistFixture, resolvedPlist);
    fs.writeFileSync(
      mockXcodebuild,
      `#!/usr/bin/env bash
set -euo pipefail
DERIVED=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-derivedDataPath" ]]; then DERIVED="$2"; shift 2; else shift; fi
done
APP="\${DERIVED}/Build/Products/Release-iphoneos/HarnessHub.app"
mkdir -p "\${APP}"
cp "${resolvedPlistFixture}" "\${APP}/Info.plist"
echo "bin" > "\${APP}/HarnessHub"
`,
      { mode: 0o755 }
    );

    const stateDir = path.join(artifactBase, "renew-state");
    const renewRoot = path.join(artifactBase, "renew-fixture");
    const renewScripts = path.join(renewRoot, "scripts");
    fs.mkdirSync(renewScripts, { recursive: true });
    for (const script of ["renew-personal-team.sh", "export-ipa.sh"]) {
      fs.copyFileSync(path.join(IOS_DIR, "scripts", script), path.join(renewScripts, script), fs.constants.COPYFILE_EXCL);
      fs.chmodSync(path.join(renewScripts, script), 0o755);
    }
    fs.copyFileSync(path.join(IOS_DIR, "AppVersion.xcconfig"), path.join(renewRoot, "AppVersion.xcconfig"));
    fs.cpSync(path.join(IOS_DIR, "Resources"), path.join(renewRoot, "Resources"), { recursive: true });
    // The signing tests use a mock compiler. The native source-build failure is covered separately.
    fs.writeFileSync(path.join(renewScripts, "verify-native-release.sh"), 'echo "Mock native release verification passed"\n');
    const renewScript = path.join(renewScripts, "renew-personal-team.sh");
    const lockedOut = execFileSync(
      "/bin/bash",
      [
        renewScript,
        "--team-id", "TEAM123456",
        "--device-udid", "00008130-0011223344556677",
        "--state-dir", stateDir,
      ],
      {
        env: { ...process.env, MOCK_LOCKED: "1", XC_BIN: mockXcrun, XCODEBUILD_BIN: mockXcodebuild, HARNESS_HUB_ARTIFACT_DIR: path.join(artifactBase, "renew-build") },
        encoding: "utf8",
      }
    );
    assert.match(lockedOut, /\[DEFERRED_LOCKED\]/);
    assert.ok(!fs.existsSync(path.join(stateDir, "last-renew.json")));

    const unlockedOut = execFileSync(
      "/bin/bash",
      [
        renewScript,
        "--team-id", "TEAM123456",
        "--device-udid", "00008130-0011223344556677",
        "--state-dir", stateDir,
      ],
      {
        env: { ...process.env, MOCK_LOCKED: "0", XC_BIN: mockXcrun, XCODEBUILD_BIN: mockXcodebuild, HARNESS_HUB_ARTIFACT_DIR: path.join(artifactBase, "renew-build") },
        encoding: "utf8",
      }
    );
    assert.match(unlockedOut, /\[OK\] 无线重签并覆盖安装成功/);
    assert.ok(fs.existsSync(path.join(stateDir, "last-renew.json")));
    assert.ok(fs.existsSync(path.join(artifactBase, "installed-marker.txt")));

    const skipOut = execFileSync(
      "/bin/bash",
      [
        renewScript,
        "--team-id", "TEAM123456",
        "--device-udid", "00008130-0011223344556677",
        "--state-dir", stateDir,
      ],
      {
        env: { ...process.env, MOCK_LOCKED: "0", XC_BIN: mockXcrun, XCODEBUILD_BIN: mockXcodebuild },
        encoding: "utf8",
      }
    );
    assert.match(skipOut, /\[SKIP\]/);

    // 3. Verify LaunchAgent plist generation & plutil lint
    const testPlist = path.join(artifactBase, "io.harnesshub.ios.renew.plist");
    execFileSync("/bin/bash", [path.join(IOS_DIR, "scripts", "install-renew-launchd.sh"), "--plist-path", testPlist], {
      env: { ...process.env, HARNESS_HUB_SIGNING_ENV: path.join(artifactBase, "signing.env") },
      stdio: "pipe",
    });
    execFileSync("/usr/bin/plutil", ["-lint", testPlist]);

    // 4. Verify preflight-env.sh keeps fallback NAS URL when no lan_nas entry exists in Info.plist
    const plistNoLan = path.join(artifactBase, "no-lan.plist");
    fs.writeFileSync(
      plistNoLan,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>HarnessHubPresetEndpoints</key><array>
<dict><key>kind</key><string>tailscale</string><key>baseURL</key><string>http://100.64.0.99:18788</string></dict>
</array></dict></plist>`
    );
    const extractedNasUrl = execFileSync(
      "/usr/bin/python3",
      [
        "-c",
        `import re, plistlib, sys
script = open(sys.argv[1]).read()
code = re.search(r"<<'PY'\\n(.*?)\\nPY", script, re.S).group(1)
sys.argv = ['preflight', sys.argv[2]]
exec(compile(code, 'preflight-py', 'exec'), {'__name__': '__main__'})`,
        path.join(IOS_DIR, "scripts", "preflight-env.sh"),
        plistNoLan,
      ],
      { encoding: "utf8" }
    ).trim();
    assert.equal(extractedNasUrl, "http://nas.local:18788");
  } finally {
    fs.rmSync(artifactBase, { recursive: true, force: true });
  }
});

