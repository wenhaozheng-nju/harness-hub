import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "bin" / "harness_maintenance.py"
SPEC = importlib.util.spec_from_file_location("harness_maintenance", SCRIPT)
maintenance = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(maintenance)


class MaintenanceTests(unittest.TestCase):
    def test_service_lease_releases_without_cutover_when_dispatch_is_still_entering(self):
        state = {"pid": 42, "draining": False, "pendingAdmissions": 0}
        draining = {**state, "draining": True, "pendingAdmissions": 1, "remainingMs": 179000}
        receipt = {"pid": 42, "token": "test-lease"}
        cfg = {"url": "http://127.0.0.1:42"}
        with patch.object(maintenance, "hub_get", side_effect=[state, draining]), \
                patch.object(maintenance, "hub_activity", return_value={"pid": 42}), \
                patch.object(maintenance, "hub_post", side_effect=[receipt, state]) as post:
            with self.assertRaisesRegex(maintenance.Blocked, "still has work"):
                with maintenance.hub_maintenance_lease(cfg, "test"):
                    self.fail("admitted a service cutover")
            self.assertEqual(post.call_args.args[-1], {"draining": False, "token": "test-lease"})

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = maintenance.Store(Path(self.temp.name))

    def test_normalizes_real_version_output_including_four_segments(self):
        for text, expected in {
            "GitHub Copilot CLI 1.0.126-4.": "1.0.126-4",
            "v24.22.1": "24.22.1",
            "codex-cli 0.178.0-alpha.5": "0.178.0-alpha.5",
            "2.1.330 (Claude Code)": "2.1.330",
            "0.52.1.1": "0.52.1.1",
            "1.159.4.1815": "1.159.4.1815",
        }.items():
            self.assertEqual(maintenance.version(text), expected)
        self.assertGreater(maintenance.version_key("1.2.3"), maintenance.version_key("1.2.3-9"))
        self.assertGreater(maintenance.version_key("1.159.4.1815"), maintenance.version_key("1.153.4.1690"))
        self.assertEqual(maintenance.version_key("1.2.3"), maintenance.version_key("1.2.3.0"))

    def test_validates_health_body(self):
        self.assertTrue(maintenance.health_payload(b"ok\n"))
        self.assertTrue(maintenance.health_payload(b'{"ok":true}'))
        self.assertTrue(maintenance.health_payload(b'{"status":"live"}'))
        self.assertFalse(maintenance.health_payload(b'{"ok":false}'))

    def test_protocol_smoke_waits_for_response_before_closing_stdin(self):
        responder = '''
import json, select, sys
request = json.loads(sys.stdin.readline())
if not select.select([sys.stdin], [], [], 0.05)[0]:
    print(json.dumps({"id": request["id"], "result": {"ready": True}}), flush=True)
sys.stdin.read()
'''
        maintenance.protocol_smoke([sys.executable, "-c", responder], self.store.root, None,
                                   {"id": 1}, "ready")

    def test_busy_process_children_excludes_and_live_pid_locks(self):
        sentinel = self.store.root / "operation.lock"
        sentinel.touch()
        dead_lock = self.store.root / "inuse.999999.lock"
        dead_lock.touch()
        live_lock = self.store.root / f"inuse.{os.getpid()}.lock"
        live_lock.touch()

        cfg = {"guard": {"isolated": True, "lockGlobs": [str(sentinel)]}}
        item = {
            "managed": {
                "processPatterns": ["/tool([ ]|$)", "/DesktopApp/tool([ ]|$)"],
                "excludeProcessPatterns": ["/DesktopApp/"],
                "livePidLockGlobs": [str(self.store.root / "inuse.*.lock")],
                "livePidLockRegex": r"inuse\.(\d+)\.lock$",
            }
        }
        with patch.object(maintenance, "process_rows", return_value=[
            (90001, 1, "/opt/tool --run"),
            (90002, 90001, "/opt/child"),
            (90003, 1, "/Applications/DesktopApp/tool --daemon"),
        ]):
            evidence = maintenance.guard_report(cfg, item)
            self.assertEqual(evidence["matchingProcesses"], 1)
            self.assertEqual(evidence["descendantProcesses"], 1)
            # sentinel + live_lock counted; dead_lock ignored
            self.assertEqual(evidence["lockFiles"], 2)
            with self.assertRaises(maintenance.Blocked):
                maintenance.require_idle(cfg, item)

    def test_unknown_activity_blocks_publication(self):
        with patch.object(maintenance, "hub_activity", side_effect=ValueError("unavailable")):
            with self.assertRaisesRegex(maintenance.GuardUnavailable, "could not verify activity"):
                maintenance.require_idle({"hub": {"url": "http://127.0.0.1:42"}}, {})

    def test_status_command_reports_reload_and_approved_counters_only(self):
        spec = {"name": "drift", "kind": "status-command", "argv": ["/bin/false"],
                "fields": ["activeSessions", "detail"]}
        item = {"id": "test-bridge", "checks": [spec], "reloadOnDrift": True}
        output = '{"needsReload":true,"activeSessions":2,"detail":"private session detail","extra":9}'
        with patch.object(maintenance, "invoke", return_value=output):
            report = maintenance.inspect_item(item, {}, self.store)
        self.assertEqual(report["alerts"], [{"state": "reload_needed"}])
        self.assertEqual(report["checks"], [
            {"name": "drift", "ok": True, "needsReload": True, "activeSessions": 2},
        ])
        with patch.object(maintenance, "invoke", return_value='{"needsReload":"true"}'):
            report = maintenance.inspect_item(item, {}, self.store)
        self.assertEqual(report["alerts"][0]["state"], "probe_failed")

    def test_legacy_bridge_can_never_trigger_unprotected_restart(self):
        cfg = {"hub": {"url": "http://127.0.0.1:42"}}
        with patch.object(maintenance, "request", return_value=(404, b"")), \
             patch.object(maintenance, "invoke") as launch:
            with self.assertRaisesRegex(maintenance.GuardUnavailable, "admission gate is unavailable"):
                maintenance.reload_bridge_safely(cfg)
        launch.assert_not_called()

    def test_preflight_error_retries_without_quarantine_or_publishing(self):
        config = {"items": [
            {"id": "gateway", "autoUpgrade": True,
             "guard": {"guardCommand": ["/bin/false"]},
             "externalUpgrader": {"argv": ["/bin/echo"]}},
            {"id": "pin", "autoUpgrade": True},
            {"id": "desktop"},
        ], "guard": {"isolated": True}}
        existing = {
            "gateway": {"version": "2.0.0", "reason": "custom guard failed exit 1"},
            "unrelated": {"version": "2.0.0", "reason": "candidate version mismatch"},
        }
        self.store.write("quarantined.json", existing)
        baseline = {"issues": [], "items": [
            {"id": "gateway", "installed": "1.0.0", "latest": "2.0.0",
             "alerts": [{"state": "update_available", "latest": "2.0.0"}]},
            {"id": "pin", "installed": "1.0.0", "latest": "1.0.0", "alerts": []},
            {"id": "desktop", "installed": "1.0.0", "latest": "2.0.0",
             "alerts": [{"state": "update_available", "latest": "2.0.0"}]},
        ]}
        with patch.object(maintenance, "inspect", return_value=baseline), \
             patch.object(maintenance, "process_rows", return_value=[]), \
             patch.object(maintenance.subprocess, "run",
                          return_value=subprocess.CompletedProcess([], 1, "", "sensitive output")) as child:
            report = maintenance.maintain(config, self.store, scheduled=True)
        actions = {a["component"]: a for a in report["actions"]}
        self.assertEqual(actions["gateway"]["result"], "deferred_check")
        self.assertEqual(actions["gateway"]["reason"], "custom activity check exited 1")
        self.assertEqual(actions["pin"]["result"], "current")
        self.assertEqual(actions["desktop"]["result"], "monitor_only")
        self.assertEqual(self.store.read("quarantined.json"), existing)
        self.assertEqual(self.store.read("maintenance-runs.json")[-1], report)
        self.assertEqual(child.call_count, 1)

    def test_shared_runtime_lease_blocks_publication(self):
        child_code = '''
import fcntl, os, sys
with open(sys.argv[1]) as stream:
    fcntl.flock(stream, fcntl.LOCK_SH)
    os.set_inheritable(stream.fileno(), True)
    os.execv("/bin/sh", ["sh", "-c", "echo ready; read _"])
'''
        lock_path = self.store.root / "run-codex.lock"
        lock_path.touch()
        child = subprocess.Popen([sys.executable, "-c", child_code, str(lock_path)],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), "ready")
            with self.assertRaises(maintenance.Blocked):
                maintenance.promote(self.store, "codex", Path("/new"), lambda _: None, lambda: None)
        finally:
            child.communicate("exit\n", timeout=5)

    def test_preflight_failure_leaves_current_release(self):
        old = {"executable": "/previous"}
        self.store.write("active-codex.json", old)

        def blocked():
            raise maintenance.Blocked("active task")

        with self.assertRaises(maintenance.Blocked):
            maintenance.promote(self.store, "codex", Path("/new"), lambda _: None, blocked)
        self.assertEqual(maintenance.active_release(self.store, "codex"), old)

    def test_post_switch_failure_rolls_back_active_and_symlink(self):
        old = {"executable": "/previous", "version": "1.0.0"}
        self.store.write("active-codex.json", old)
        maintenance._sync_current_symlink(self.store, "codex", "/previous")
        calls = []

        def validate(candidate):
            calls.append(candidate)
            if len(calls) == 2:
                self.assertEqual(self.store.read("active-codex.json")["executable"], "/candidate")
                self.assertEqual(maintenance.active_release(self.store, "codex"), old)
                raise ValueError("injected post-switch smoke failure")

        with self.assertRaisesRegex(ValueError, "post-switch"):
            maintenance.promote(self.store, "codex", Path("/candidate"), validate, lambda: None,
                                {"version": "2.0.0"}, fallback="/fallback")
        self.assertEqual(self.store.read("active-codex.json"), old)
        self.assertEqual(os.readlink(self.store.root / "current" / "codex"), "/previous")
        self.assertIsNone(self.store.read("pending-codex.json"))

    def test_interrupted_publication_uses_old_release(self):
        old = {"executable": "/previous"}
        self.store.write("pending-codex.json", {"previous": old})
        self.store.write("active-codex.json", {"executable": "/broken"})
        self.assertEqual(maintenance.active_release(self.store, "codex"), old)

    def test_completed_publication_preserves_previous_release_and_updates_symlink(self):
        old = {"executable": "/previous", "version": "1.0.0"}
        self.store.write("active-codex.json", old)
        maintenance.promote(self.store, "codex", Path("/candidate"), lambda _: None, lambda: None,
                            {"version": "2.0.0"})
        active = maintenance.active_release(self.store, "codex")
        self.assertEqual(active["executable"], "/candidate")
        self.assertEqual(active["previous"], old)
        self.assertEqual(os.readlink(self.store.root / "current" / "codex"), "/candidate")
        self.assertIsNone(self.store.read("pending-codex.json"))

    def test_sparkle_and_omaha_upstream_parsers(self):
        sparkle_xml = b'''<?xml version="1.0"?>
        <rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
          <channel>
            <item><sparkle:shortVersionString>26.1215.40051</sparkle:shortVersionString></item>
            <item><sparkle:shortVersionString>26.1215.41732</sparkle:shortVersionString></item>
          </channel>
        </rss>'''
        omaha_xml = b'''<?xml version="1.0"?>
        <response protocol="3.0"><app appid="x"><updatecheck status="ok">
          <manifest version="1.159.4.1815"/>
        </updatecheck></app></response>'''
        with patch.object(maintenance, "request", return_value=(200, sparkle_xml)):
            v = maintenance.resolve_upstream_version(
                {"upstream": {"kind": "sparkle", "url": "https://example.com/appcast.xml"}},
                "26.1212.21740",
            )
            self.assertEqual(v, "26.1215.41732")
        with patch.object(maintenance, "request", return_value=(200, omaha_xml)):
            v2 = maintenance.resolve_upstream_version(
                {"upstream": {"kind": "omaha", "appId": "x"}},
                "1.153.4.1690",
            )
            self.assertEqual(v2, "1.159.4.1815")

    def test_maintain_defers_busy_quarantines_broken_and_skips_quarantined(self):
        cfg = {
            "stateDir": str(self.store.root),
            "guard": {"isolated": True},
            "items": [
                {"id": "busy-cli", "autoUpgrade": True, "npm": "@openai/codex"},
                {"id": "broken-cli", "autoUpgrade": True, "npm": "@github/copilot"},
            ],
        }
        fake_baseline = {
            "at": "now",
            "items": [
                {
                    "id": "busy-cli",
                    "installed": "0.170.0",
                    "latest": "0.179.0",
                    "alerts": [{"state": "update_available", "installed": "0.170.0", "latest": "0.179.0"}],
                },
                {
                    "id": "broken-cli",
                    "installed": "1.0.0",
                    "latest": "1.0.2",
                    "alerts": [{"state": "update_available", "installed": "1.0.0", "latest": "1.0.2"}],
                },
            ],
            "issues": [],
        }

        def fake_upgrade(_cfg, _store, item, target, **_kw):
            if item["id"] == "busy-cli":
                raise maintenance.Blocked("active session")
            raise ValueError("patch anchor mismatch")

        with patch.object(maintenance, "inspect", return_value=fake_baseline), \
             patch.object(maintenance, "upgrade", side_effect=fake_upgrade):
            first = maintenance.maintain(cfg, self.store, scheduled=True)
            by_comp = {a["component"]: a for a in first["actions"]}
            self.assertEqual(by_comp["busy-cli"]["result"], "deferred_busy")
            self.assertEqual(by_comp["broken-cli"]["result"], "quarantined_failed")

            # Next scheduled maintain retries busy-cli and skips already-quarantined broken-cli 1.0.2
            second = maintenance.maintain(cfg, self.store, scheduled=True)
            by_comp2 = {a["component"]: a for a in second["actions"]}
            self.assertEqual(by_comp2["busy-cli"]["result"], "deferred_busy")
            self.assertEqual(by_comp2["broken-cli"]["result"], "quarantined_skip")

    def test_failed_cli_upgrade_cleans_unpromoted_release_dir(self):
        bin_dir = self.store.root / "fake-bin"
        bin_dir.mkdir()
        for tool in ("node", "npm"):
            p = bin_dir / tool
            p.write_text("#!/bin/sh\nexit 0\n")
            p.chmod(0o755)
        cfg = {"stateDir": str(self.store.root), "nodeBinDir": str(bin_dir), "guard": {"isolated": True}}
        item = {
            "id": "copilot-cli",
            "npm": "@github/copilot",
            "managed": {"kind": "npm", "bin": "copilot"},
        }
        with patch.object(maintenance, "require_idle", return_value=None), patch.object(
            maintenance, "invoke", side_effect=RuntimeError("npm tar failed")
        ):
            with self.assertRaises(RuntimeError):
                maintenance.upgrade(cfg, self.store, item, "1.0.99")
        releases = self.store.root / "releases"
        self.assertEqual(list(releases.glob("copilot-cli-1.0.99-*")), [])

    def test_reload_quarantine_keys_on_drift_digest_not_literal_reload(self):
        cfg = {
            "stateDir": str(self.store.root),
            "items": [{"id": "harness-hub", "autoUpgrade": True, "reloadOnDrift": True}],
        }
        first_obs = {
            "items": [{
                "id": "harness-hub",
                "checks": [],
                "alerts": [{"state": "reload_needed", "targetDigest": "aaaa1111aaaa1111"}],
            }],
            "issues": [],
        }
        second_obs = {
            "items": [{
                "id": "harness-hub",
                "checks": [],
                "alerts": [{"state": "reload_needed", "targetDigest": "bbbb2222bbbb2222"}],
            }],
            "issues": [],
        }
        with patch.object(maintenance, "inspect", return_value=first_obs), \
                patch.object(maintenance, "upgrade", side_effect=ValueError("reload timeout")):
            summary1 = maintenance.maintain(cfg, self.store, scheduled=True)
        self.assertEqual(summary1["actions"][0]["result"], "quarantined_failed")
        self.assertEqual(self.store.read("quarantined.json")["harness-hub"]["version"], "reload:aaaa1111aaaa1111")

        with patch.object(maintenance, "inspect", return_value=second_obs), \
                patch.object(maintenance, "upgrade", return_value={"result": "published"}) as upg:
            summary2 = maintenance.maintain(cfg, self.store, scheduled=True)
        self.assertEqual(summary2["actions"][0]["result"], "upgraded")
        upg.assert_called_once()

    def test_quarantine_ttl_local_host_lsof_and_update_with_unavailable_gate(self):
        old_ts = "2020-01-01T00:00:00+00:00"
        self.store.write("quarantined.json", {
            "transient-app": {"version": "2.0.0", "at": old_ts, "reason": "reload timeout", "deterministic": False},
            "bad-hash-app": {"version": "2.0.0", "at": old_ts, "reason": "checksum mismatch", "deterministic": True},
        })
        self.assertIsNone(maintenance.candidate_quarantine(self.store, "transient-app"))
        self.assertIsNotNone(maintenance.candidate_quarantine(self.store, "bad-hash-app"))
        self.assertTrue(maintenance._is_local_host("100.64.0.1"))
        self.assertFalse(maintenance._lsof_stderr_fatal("lsof: WARNING: can't stat() smbfs file system\n"))
        self.assertTrue(maintenance._lsof_stderr_fatal("lsof: fatal error\n"))

        cfg_up = {
            "stateDir": str(self.store.root),
            "items": [{"id": "harness-hub", "autoUpgrade": True, "reloadOnDrift": True}],
        }
        obs_both = {
            "items": [{
                "id": "harness-hub",
                "installed": "1.0.0",
                "latest": "2.0.0",
                "checks": [{"name": "m", "ok": True, "maintenanceGateAvailable": False}],
                "alerts": [
                    {"state": "update_available", "installed": "1.0.0", "latest": "2.0.0"},
                    {"state": "reload_needed", "targetDigest": "aaaa1111aaaa1111"},
                ],
            }],
            "issues": [],
        }
        with patch.object(maintenance, "inspect", return_value=obs_both), \
                patch.object(maintenance, "upgrade", return_value={"result": "published"}) as upg:
            res = maintenance.maintain(cfg_up, self.store, scheduled=True)
        self.assertEqual(res["actions"][0]["result"], "upgraded")
        upg.assert_called_once()

    def test_post_upgrade_retry_precedence_timeout_and_diag_redaction(self):
        cfg = {"stateDir": str(self.store.root)}
        item = {
            "id": "demo-app",
            "externalUpgrader": {
                "argv": ["/bin/echo", "{version}"],
                "rollbackArgv": ["/bin/false"],
                "timeout": 30,
                "verifyVersion": True,
            },
        }
        ok_res = subprocess.CompletedProcess(["/bin/echo", "2.0.0"], 0, "", "")
        mismatch = {"installed": "1.0.0", "alerts": []}
        matched = {"installed": "2.0.0", "alerts": []}
        with patch.object(maintenance, "require_idle"), \
                patch.object(maintenance.subprocess, "run", return_value=ok_res), \
                patch.object(maintenance, "inspect_item", side_effect=[mismatch, matched]) as insp, \
                patch.object(maintenance.time, "sleep"):
            maintenance._run_external_upgrader(cfg, self.store, item, "2.0.0")
        self.assertEqual(insp.call_count, 2)

        with patch.object(maintenance, "require_idle"), \
                patch.object(
                    maintenance.subprocess,
                    "run",
                    side_effect=subprocess.TimeoutExpired(
                        ["/bin/echo", "2.0.0"],
                        30,
                        stderr=b"Authorization: Bearer topsecretvalue https://example.com/api?access_token=abc123&ok=1",
                    ),
                ):
            with self.assertRaises(maintenance.GuardUnavailable):
                maintenance._run_external_upgrader(cfg, self.store, item, "2.0.0")
        log_text = (self.store.root / "upgrader-errors.log").read_text(encoding="utf-8")
        self.assertNotIn("topsecretvalue", log_text)
        self.assertNotIn("abc123", log_text)
        self.assertIn("&ok=1", log_text)

        with patch.object(maintenance, "require_idle"), \
                patch.object(
                    maintenance.subprocess,
                    "run",
                    side_effect=[ok_res, OSError("missing rollback")],
                ), \
                patch.object(maintenance, "inspect_item", return_value=mismatch), \
                patch.object(maintenance.time, "sleep"):
            with self.assertRaisesRegex(ValueError, "rollback exited non-zero"):
                maintenance._run_external_upgrader(cfg, self.store, item, "2.0.0")

    def test_stale_quarantine_re_escalates_every_24h_instead_of_staying_unchanged(self):
        from datetime import datetime, timedelta, timezone
        old_at = (datetime.now(timezone.utc) - timedelta(hours=30)).isoformat()
        self.store.write("quarantined.json", {
            "openclaw": {"version": "2026.12.22", "at": old_at, "reason": "external upgrader exit 1", "deterministic": True}
        })
        cfg = {
            "stateDir": str(self.store.root),
            "notificationCommand": "/usr/bin/true",
            "items": [{
                "id": "openclaw",
                "npm": "openclaw",
                "checks": [{"name": "installed-package", "kind": "command", "argv": ["/bin/echo", "2026.12.20"]}],
            }],
        }
        alerts_sent = []
        def fake_alert(_cfg, title, body):
            alerts_sent.append((title, body))
            return "submitted"
        with patch.object(maintenance, "check", return_value={"version": "2026.12.20"}), \
                patch.object(maintenance, "resolve_upstream_version", return_value="2026.12.22"), \
                patch.object(maintenance, "desktop_alert", side_effect=fake_alert):
            first = maintenance.inspect(cfg, self.store, silent=True)
            second = maintenance.inspect(cfg, self.store, silent=True)
        self.assertEqual(first["notification"], "submitted")
        self.assertTrue(first["issues"][0].get("quarantinedStale"))
        self.assertIn("隔离超期提醒", alerts_sent[0][0])
        self.assertIn("openclaw", alerts_sent[0][1])
        self.assertEqual(second["notification"], "unchanged")
        self.assertEqual(len(alerts_sent), 1)


if __name__ == "__main__":
    unittest.main()
