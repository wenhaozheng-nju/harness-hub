import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IOS_DIR = path.resolve(__dirname, "..");

function extractUserScriptFromSwift() {
  const swiftPath = path.join(IOS_DIR, "Sources", "HarnessHubCore", "NativeBridgeUserScript.swift");
  const src = fs.readFileSync(swiftPath, "utf8");
  const startMarker = 'public static let source: String = #"""';
  const endMarker = '"""#';
  const startIdx = src.indexOf(startMarker);
  assert.ok(startIdx >= 0, "Found #\"\"\" start in NativeBridgeUserScript.swift");
  const bodyStart = startIdx + startMarker.length;
  const endIdx = src.indexOf(endMarker, bodyStart);
  assert.ok(endIdx > bodyStart, "Found \"\"\"# end in NativeBridgeUserScript.swift");
  return src.slice(bodyStart, endIdx);
}

function createMinimalDOM({ mode = "session" } = {}) {
  const listeners = new Map();
  const postedMessages = [];

  function makeEl(tag, attrs = {}) {
    const elListeners = new Map();
    const children = [];
    const classes = new Set((attrs.className || "").split(/\s+/).filter(Boolean));
    const el = {
      tagName: tag.toUpperCase(),
      id: attrs.id || "",
      value: attrs.value || "",
      innerHTML: "",
      textContent: attrs.textContent || "",
      style: {},
      dataset: { ...(attrs.dataset || {}) },
      parentElement: null,
      parentNode: null,
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (x) => classes.has(x),
      },
      getAttribute(k) {
        if (k.startsWith("data-")) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return this.dataset[camel] ?? null;
        }
        return attrs[k] ?? null;
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        children.push(child);
        return child;
      },
      insertBefore(newNode, refNode) {
        newNode.parentElement = this;
        newNode.parentNode = this;
        const idx = children.indexOf(refNode);
        if (idx >= 0) children.splice(idx, 0, newNode);
        else children.push(newNode);
        return newNode;
      },
      remove() {
        if (this.parentNode) {
          const idx = this.parentNode._children.indexOf(this);
          if (idx >= 0) this.parentNode._children.splice(idx, 1);
        }
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (matchesSelector(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(selector) {
        return findFirst(this, selector);
      },
      querySelectorAll(selector) {
        const out = [];
        collectAll(this, selector, out);
        return out;
      },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      dispatchEvent(evt) {
        const list = elListeners.get(evt.type) || [];
        for (const fn of list) fn(evt);
      },
      focus() {},
      getBoundingClientRect() {
        return { left: 20, top: 140, width: 200, height: 24, bottom: 164 };
      },
      _children: children,
    };
    return el;
  }

  function hasAncestorId(el, id) {
    let cur = el.parentElement;
    while (cur) {
      if (cur.id === id) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function matchesSelector(el, selector) {
    return selector.split(",").some((raw) => {
      const s = raw.trim();
      if (!s) return false;
      if (s === "#messagesViewport .msg-row") {
        return el.classList.contains("msg-row") && hasAncestorId(el, "messagesViewport");
      }
      if (s === "#astStream .ast-turn") {
        return el.classList.contains("ast-turn") && hasAncestorId(el, "astStream");
      }
      if (s.startsWith("#")) return el.id === s.slice(1);
      if (s.startsWith(".")) return el.classList.contains(s.slice(1));
      if (s === "textarea" || s === "input") return el.tagName === s.toUpperCase();
      return false;
    });
  }

  function findFirst(root, selector) {
    for (const child of root._children || []) {
      if (matchesSelector(child, selector)) return child;
      const nested = findFirst(child, selector);
      if (nested) return nested;
    }
    return null;
  }

  function collectAll(root, selector, out) {
    for (const child of root._children || []) {
      if (matchesSelector(child, selector)) out.push(child);
      collectAll(child, selector, out);
    }
  }

  const head = makeEl("head");
  const body = makeEl("body");

  const messagesViewport = makeEl("div", { id: "messagesViewport" });
  const assistantMsg = makeEl("div", { className: "msg-row assistant" });
  const kicker = makeEl("span", { className: "msg-role-kicker", textContent: "Codex 助手 · 10:20" });
  assistantMsg.appendChild(kicker);
  const msgTextNode = { nodeType: 3, parentElement: assistantMsg };
  messagesViewport.appendChild(assistantMsg);

  const diffDrawer = makeEl("aside", { id: "diffDrawer" });
  const diffCode = makeEl("pre", { className: "diff-line" });
  const diffTextNode = { nodeType: 3, parentElement: diffCode };
  diffDrawer.appendChild(diffCode);

  const followupWrap = makeEl("div", { id: "followupWrap" });
  const followupForm = makeEl("form", { id: "followupForm" });
  const followupInput = makeEl("textarea", { id: "followupInput", value: "" });
  followupForm.appendChild(followupInput);
  followupWrap.appendChild(followupForm);

  const astStream = makeEl("div", { id: "astStream" });
  const astMsg = makeEl("div", { className: "ast-turn" });
  const masterTag = makeEl("span", { className: "ast-master-tag", textContent: "Gemini 主控" });
  astMsg.appendChild(masterTag);
  const astTextNode = { nodeType: 3, parentElement: astMsg };
  astStream.appendChild(astMsg);

  const astWrap = makeEl("div", { id: "astWrap" });
  const astComposerForm = makeEl("form", { id: "astComposerForm" });
  const astComposerInput = makeEl("textarea", { id: "astComposerInput", value: "" });
  astComposerForm.appendChild(astComposerInput);
  astWrap.appendChild(astComposerForm);

  if (mode === "session") {
    body.appendChild(messagesViewport);
    body.appendChild(diffDrawer);
    body.appendChild(followupWrap);
  } else {
    body.appendChild(astStream);
    body.appendChild(astWrap);
  }

  let currentSelectionText = "";
  let currentAnchorNode = mode === "session" ? msgTextNode : astTextNode;

  const document = {
    readyState: "complete",
    head,
    body,
    documentElement: makeEl("html"),
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => findFirst(body, `#${id}`) || findFirst(head, `#${id}`),
    querySelector: (sel) => findFirst(body, sel),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of listeners.get(evt.type) || []) fn(evt);
    },
  };

  const windowObj = {
    document,
    innerWidth: 393,
    innerHeight: 852,
    isSecureContext: false,
    location: { protocol: "http:", hash: "#/session/codex/test-1" },
    CSS: { escape: (s) => s },
    Event: class Event {
      constructor(type, opts = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
      }
    },
    getSelection() {
      return {
        isCollapsed: !currentSelectionText,
        rangeCount: currentSelectionText ? 1 : 0,
        anchorNode: currentAnchorNode,
        toString: () => currentSelectionText,
        removeAllRanges() {
          currentSelectionText = "";
        },
        getRangeAt() {
          return {
            commonAncestorContainer: currentAnchorNode,
            getBoundingClientRect: () => ({ left: 24, top: 180, width: 120, height: 22, bottom: 202 }),
          };
        },
      };
    },
    addEventListener() {},
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    clearTimeout() {},
    webkit: {
      messageHandlers: {
        harnessHub: {
          postMessage(msg) {
            postedMessages.push(msg);
          },
        },
      },
    },
  };
  windowObj.window = windowObj;

  return {
    windowObj,
    document,
    postedMessages,
    followupForm,
    followupInput,
    astComposerForm,
    astComposerInput,
    setSelection(text, target = "msg") {
      currentAnchorNode = target === "diff" ? diffTextNode : mode === "session" ? msgTextNode : astTextNode;
      currentSelectionText = text;
      document.dispatchEvent({ type: "selectionchange" });
    },
  };
}

test("NativeBridgeUserScript: partial-message selection quote-reply in Session Console & Assistant View + HTTP Notification shim", () => {
  const scriptSource = extractUserScriptFromSwift();

  // 1) Session Console (#messagesViewport .msg-row + #diffDrawer -> #followupForm / #followupInput)
  const dom = createMinimalDOM({ mode: "session" });
  vm.runInNewContext(scriptSource, dom.windowObj);

  // Select partial text inside assistant message & invoke native edit-menu hook
  dom.setSelection("const port = 18788;\napp.listen(port);", "msg");
  assert.equal(dom.windowObj.__harnessHubQuoteCurrentSelection(), true, "Captured selected partial message");

  // Stack a second partial quote from #diffDrawer
  dom.setSelection("proxy_buffering off;", "diff");
  assert.equal(dom.windowObj.__harnessHubQuoteCurrentSelection(), true, "Captured stacked diff selection");

  // Submit #followupForm; document capture listener prepends Markdown quotes into #followupInput
  dom.followupInput.value = "请确认这两处配置是否一致？";
  dom.document.dispatchEvent({ type: "submit", target: dom.followupForm });

  assert.match(dom.followupInput.value, /> \*\*\[引用自 Codex 助手\]\*\*/);
  assert.match(dom.followupInput.value, /> const port = 18788;\n> app\.listen\(port\);/);
  assert.match(dom.followupInput.value, /> \*\*\[引用自 Diff 代码片段\]\*\*\n> proxy_buffering off;/);
  assert.ok(dom.followupInput.value.endsWith("\n\n请确认这两处配置是否一致？"));

  // 2) Assistant Console (#astStream .ast-turn -> #astComposerForm / #astComposerInput)
  const astDom = createMinimalDOM({ mode: "assistant" });
  vm.runInNewContext(scriptSource, astDom.windowObj);
  astDom.setSelection("建议只保留一个活跃 SSE 连接");
  assert.equal(astDom.windowObj.__harnessHubQuoteCurrentSelection(), true);
  astDom.astComposerInput.value = "按这个改吧";
  astDom.document.dispatchEvent({ type: "submit", target: astDom.astComposerForm });
  assert.match(astDom.astComposerInput.value, /> \*\*\[引用自 Gemini 主控\]\*\*\n> 建议只保留一个活跃 SSE 连接/);
  assert.ok(astDom.astComposerInput.value.endsWith("\n\n按这个改吧"));

  // 3) HTTP Insecure-Origin window.Notification polyfill -> Native iOS bridge
  const notif = new dom.windowObj.Notification("Codex 任务已完成", {
    body: "点击查看变更摘要",
    tag: "run-done-1",
  });
  assert.ok(notif);
  const forwarded = dom.postedMessages.find((m) => m.type === "notify");
  assert.ok(forwarded, "HTTP Notification forwarded to native iOS WKScriptMessageHandler");
  assert.equal(forwarded.title, "Codex 任务已完成");
  assert.equal(forwarded.hash, "#/session/codex/test-1");
});

test("export-ipa.sh + renew-personal-team.sh + install-renew-launchd.sh end-to-end sandboxed verification", () => {
  const artifactBase = path.join(
    os.homedir(),
    ".local",
    "share",
    "codex",
    "task-artifacts",
    "2026-12-20",
    "harness-hub-ios",
    `node-test-${process.pid}`
  );
  fs.mkdirSync(artifactBase, { recursive: true });

  try {
    // 1. Prepare mock iOS .app bundle to verify IPA packaging & atomic iCloud sync
    const mockAppDir = path.join(artifactBase, "MockBuild", "HarnessHub.app");
    fs.mkdirSync(mockAppDir, { recursive: true });
    fs.copyFileSync(path.join(IOS_DIR, "Resources", "Info.plist"), path.join(mockAppDir, "Info.plist"));
    fs.writeFileSync(path.join(mockAppDir, "HarnessHub"), "mock-arm64-macho-placeholder");

    const fakeICloudRoot = path.join(artifactBase, "FakeICloudRoot", "HarnessHub-iOS");
    fs.mkdirSync(path.dirname(fakeICloudRoot), { recursive: true });

    execFileSync(
      "/bin/bash",
      [
        path.join(IOS_DIR, "scripts", "export-ipa.sh"),
        "--mode",
        "unsigned",
        "--app-bundle",
        mockAppDir,
        "--artifact-dir",
        path.join(artifactBase, "export-work"),
        "--icloud-dir",
        fakeICloudRoot,
      ],
      { stdio: "pipe" }
    );

    const syncedIpa = path.join(fakeICloudRoot, "HarnessHub.ipa");
    const syncedManifest = path.join(fakeICloudRoot, "HarnessHub.manifest.json");
    assert.ok(fs.existsSync(syncedIpa), "HarnessHub.ipa synced to target iCloud folder");
    assert.ok(fs.existsSync(syncedManifest), "HarnessHub.manifest.json synced to target iCloud folder");

    const leftoverTmp = fs.readdirSync(fakeICloudRoot).filter((n) => n.includes(".tmp."));
    assert.equal(leftoverTmp.length, 0, "Zero temporary files left in iCloud folder");

    const manifest = JSON.parse(fs.readFileSync(syncedManifest, "utf8"));
    assert.equal(manifest.mode, "unsigned");
    assert.ok(manifest.nasPrimaryEndpoint.startsWith("http"), "Manifest includes nasPrimaryEndpoint from Info.plist");
    assert.ok(manifest.tailscaleEndpoint.startsWith("http"), "Manifest includes tailscaleEndpoint from Info.plist");

    // Unpack IPA to verify Apple Payload/HarnessHub.app structure
    const unpackDir = path.join(artifactBase, "unpacked-ipa");
    execFileSync("/usr/bin/ditto", ["-x", "-k", syncedIpa, unpackDir]);
    assert.ok(fs.existsSync(path.join(unpackDir, "Payload", "HarnessHub.app", "Info.plist")));

    // 2. Test renew-personal-team.sh lock-state deferral & unlocked renewal state machine
    const binMocks = path.join(artifactBase, "mock-bins");
    fs.mkdirSync(binMocks, { recursive: true });
    const mockXcrun = path.join(binMocks, "mock-xcrun.sh");
    const mockXcodebuild = path.join(binMocks, "mock-xcodebuild.sh");

    fs.writeFileSync(
      mockXcrun,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--sdk" ]]; then
  echo "/Mock/iPhoneOS.sdk"
  exit 0
fi
if [[ "\${1:-}" == "devicectl" && "\${2:-}" == "list" ]]; then
  OUT="\${5}"
  cat > "\${OUT}" <<'JSON'
{"result":{"devices":[{"identifier":"00008130-0011223344556677","connectionProperties":{"pairingState":"paired","tunnelState":"connected","transportType":"localNetwork"}}]}}
JSON
  exit 0
fi
if [[ "\${1:-}" == "devicectl" && "\${2:-}" == "device" && "\${3:-}" == "info" && "\${4:-}" == "lockState" ]]; then
  OUT="\${8}"
  if [[ "\${MOCK_LOCKED:-0}" == "1" ]]; then
    echo '{"result":{"passcodeRequired":true}}' > "\${OUT}"
  else
    echo '{"result":{"passcodeRequired":false}}' > "\${OUT}"
  fi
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
cp "${path.join(IOS_DIR, "Resources", "Info.plist")}" "\${APP}/Info.plist"
echo "bin" > "\${APP}/HarnessHub"
`,
      { mode: 0o755 }
    );

    const stateDir = path.join(artifactBase, "renew-state");
    const lockedOut = execFileSync(
      "/bin/bash",
      [
        path.join(IOS_DIR, "scripts", "renew-personal-team.sh"),
        "--team-id",
        "TEAM123456",
        "--device-udid",
        "00008130-0011223344556677",
        "--state-dir",
        stateDir,
      ],
      {
        env: {
          ...process.env,
          MOCK_LOCKED: "1",
          XC_BIN: mockXcrun,
          XCODEBUILD_BIN: mockXcodebuild,
          HARNESS_HUB_ARTIFACT_DIR: path.join(artifactBase, "renew-build"),
        },
        encoding: "utf8",
      }
    );
    assert.match(lockedOut, /\[DEFERRED_LOCKED\]/);
    assert.ok(!fs.existsSync(path.join(stateDir, "last-renew.json")), "Locked iPhone deferred cleanly without false state write");

    const unlockedOut = execFileSync(
      "/bin/bash",
      [
        path.join(IOS_DIR, "scripts", "renew-personal-team.sh"),
        "--team-id",
        "TEAM123456",
        "--device-udid",
        "00008130-0011223344556677",
        "--state-dir",
        stateDir,
      ],
      {
        env: {
          ...process.env,
          MOCK_LOCKED: "0",
          XC_BIN: mockXcrun,
          XCODEBUILD_BIN: mockXcodebuild,
          HARNESS_HUB_ARTIFACT_DIR: path.join(artifactBase, "renew-build"),
        },
        encoding: "utf8",
      }
    );
    assert.match(unlockedOut, /\[OK\] 无线重签并覆盖安装成功/);
    assert.ok(fs.existsSync(path.join(stateDir, "last-renew.json")));
    assert.ok(fs.existsSync(path.join(artifactBase, "installed-marker.txt")));

    const skipOut = execFileSync(
      "/bin/bash",
      [
        path.join(IOS_DIR, "scripts", "renew-personal-team.sh"),
        "--team-id",
        "TEAM123456",
        "--device-udid",
        "00008130-0011223344556677",
        "--state-dir",
        stateDir,
      ],
      {
        env: {
          ...process.env,
          MOCK_LOCKED: "0",
          XC_BIN: mockXcrun,
          XCODEBUILD_BIN: mockXcodebuild,
        },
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
  } finally {
    fs.rmSync(artifactBase, { recursive: true, force: true });
  }
});
