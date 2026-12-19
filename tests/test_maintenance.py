import importlib.util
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
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = maintenance.Store(Path(self.temp.name))

    def test_normalizes_real_version_output(self):
        for text, expected in {
            "GitHub Copilot CLI 1.0.126-4.": "1.0.126-4",
            "v24.22.1": "24.22.1",
            "codex-cli 0.178.0-alpha.5": "0.178.0-alpha.5",
        }.items():
            self.assertEqual(maintenance.version(text), expected)
        self.assertGreater(maintenance.version_key("1.2.3"), maintenance.version_key("1.2.3-9"))

    def test_validates_health_body(self):
        self.assertTrue(maintenance.health_payload(b"ok\n"))
        self.assertTrue(maintenance.health_payload(b'{"ok":true}'))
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

    def test_busy_process_children_and_disk_locks(self):
        sentinel = self.store.root / "operation.lock"
        sentinel.touch()
        cfg = {"guard": {"isolated": True, "lockGlobs": [str(sentinel)]}}
        item = {"managed": {"processPatterns": ["/tool([ ]|$)"]}}
        with patch.object(maintenance, "process_rows", return_value=[
            (90001, 1, "/opt/tool --run"), (90002, 90001, "/opt/child"),
        ]):
            evidence = maintenance.guard_report(cfg, item)
            self.assertEqual(evidence["matchingProcesses"], 1)
            self.assertEqual(evidence["descendantProcesses"], 1)
            self.assertEqual(evidence["lockFiles"], 1)
            with self.assertRaises(maintenance.Blocked):
                maintenance.require_idle(cfg, item)

    def test_unknown_activity_blocks_publication(self):
        with patch.object(maintenance, "hub_activity", side_effect=ValueError("unavailable")):
            with self.assertRaisesRegex(ValueError, "unavailable"):
                maintenance.require_idle({"hub": {"url": "http://127.0.0.1:42"}}, {})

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

    def test_post_switch_failure_rolls_back_before_consumers_can_adopt(self):
        old = {"executable": "/previous", "version": "1.0.0"}
        self.store.write("active-codex.json", old)
        calls = []

        def validate(candidate):
            calls.append(candidate)
            if len(calls) == 2:
                self.assertEqual(self.store.read("active-codex.json")["executable"], "/candidate")
                self.assertEqual(maintenance.active_release(self.store, "codex"), old)
                raise ValueError("injected post-switch smoke failure")

        with self.assertRaisesRegex(ValueError, "post-switch"):
            maintenance.promote(self.store, "codex", Path("/candidate"), validate, lambda: None,
                                {"version": "2.0.0"})
        self.assertEqual(self.store.read("active-codex.json"), old)
        self.assertIsNone(self.store.read("pending-codex.json"))

    def test_interrupted_publication_uses_old_release(self):
        old = {"executable": "/previous"}
        self.store.write("pending-codex.json", {"previous": old})
        self.store.write("active-codex.json", {"executable": "/broken"})
        self.assertEqual(maintenance.active_release(self.store, "codex"), old)

    def test_completed_publication_preserves_previous_release(self):
        old = {"executable": "/previous", "version": "1.0.0"}
        self.store.write("active-codex.json", old)
        maintenance.promote(self.store, "codex", Path("/candidate"), lambda _: None, lambda: None,
                            {"version": "2.0.0"})
        active = maintenance.active_release(self.store, "codex")
        self.assertEqual(active["executable"], "/candidate")
        self.assertEqual(active["previous"], old)
        self.assertIsNone(self.store.read("pending-codex.json"))


if __name__ == "__main__":
    unittest.main()
