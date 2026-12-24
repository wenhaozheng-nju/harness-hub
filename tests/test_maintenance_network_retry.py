import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch
from urllib.error import URLError


SCRIPT = Path(__file__).resolve().parents[1] / "bin" / "harness_maintenance.py"
SPEC = importlib.util.spec_from_file_location("harness_maintenance_network_retry", SCRIPT)
maintenance = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(maintenance)


class MaintenanceNetworkRetryTests(unittest.TestCase):
    def setUp(self):
        self.config = {"url": "http://127.0.0.1:42"}

    def test_hub_get_retries_url_errors_and_reports_persistent_failure(self):
        failure = URLError("offline")
        success = (200, b'{"ok":true}')
        with patch.object(maintenance, "request", side_effect=[failure, success]) as request, \
                patch.object(maintenance.time, "sleep") as sleep:
            self.assertEqual(maintenance.hub_get(self.config, "/api/health-metrics"), {"ok": True})
        self.assertEqual(request.call_count, 2)
        sleep.assert_called_once_with(0.5)
        with patch.object(maintenance, "request", side_effect=failure) as request, \
                patch.object(maintenance.time, "sleep"):
            with self.assertRaises(URLError) as raised:
                maintenance.hub_get(self.config, "/api/health-metrics")
        self.assertIs(raised.exception, failure)
        self.assertEqual(request.call_count, 2)

    def test_hub_connected_retries_url_errors_and_reports_persistent_failure(self):
        failure = URLError("offline")
        response = MagicMock()
        response.__enter__.return_value = io.BytesIO(b'data: {"type":"connected","activeRuns":[]}\n')
        with patch.object(maintenance, "build_opener") as opener, \
                patch.object(maintenance.time, "sleep") as sleep:
            opener.return_value.open.side_effect = [failure, response]
            self.assertEqual(maintenance.hub_connected(self.config)["type"], "connected")
        self.assertEqual(opener.return_value.open.call_count, 2)
        sleep.assert_called_once_with(0.5)
        with patch.object(maintenance, "build_opener") as opener, \
                patch.object(maintenance.time, "sleep"):
            opener.return_value.open.side_effect = failure
            with self.assertRaises(URLError) as raised:
                maintenance.hub_connected(self.config)
        self.assertIs(raised.exception, failure)
        self.assertEqual(opener.return_value.open.call_count, 2)

    def test_inspection_reports_network_errors_instead_of_name_error(self):
        failure = URLError("offline")
        spec = {"name": "authenticated-activity", "kind": "hub", "field": "activity"}
        cfg = {"hub": self.config}
        store = MagicMock()
        store.read.return_value = {}
        with patch.object(maintenance, "request", side_effect=failure), \
                patch.object(maintenance.time, "sleep"):
            result = maintenance.inspect_item({"id": "harness-hub", "checks": [spec]}, cfg, store)
        self.assertEqual(result["alerts"], [
            {"state": "probe_failed", "check": "authenticated-activity", "reason": "URLError"},
        ])
        self.assertEqual(json.loads(json.dumps(result))["checks"][0]["ok"], False)

    def test_runtime_mcp_initializes_and_supports_json_and_sse(self):
        result = {"jsonrpc": "2.0", "id": 1, "result": {
            "protocolVersion": "2025-06-18",
            "serverInfo": {"name": "browseros-neo", "version": "0.0.104"},
        }}
        with tempfile.TemporaryDirectory() as tmp:
            runtime = Path(tmp) / "runtime.json"
            runtime.write_text(json.dumps({"url": "http://127.0.0.1:9010/other"}))
            spec = {"kind": "runtime-mcp", "path": str(runtime), "serverName": "browseros-neo"}
            sse = ("event: message" + chr(13) + chr(10) + "data: " +
                   json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) +
                   (chr(13) + chr(10)) * 2 + "event: message" + chr(13) + chr(10) +
                   "data: " + json.dumps(result) + (chr(13) + chr(10)) * 2).encode()
            for response in (json.dumps(result).encode(), sse):
                with self.subTest(response=response), patch.object(maintenance, "request", return_value=(200, response)) as request:
                    observed = maintenance.check(spec, {})
                self.assertEqual(observed, {"http": 200, "serverName": "browseros-neo",
                                            "version": "0.0.104", "protocolVersion": "2025-06-18"})
                self.assertEqual(request.call_args.args[0], "http://127.0.0.1:9010/mcp")
                sent = json.loads(request.call_args.kwargs["data"])
                self.assertEqual(sent["method"], "initialize")
                self.assertEqual(sent["params"]["protocolVersion"], "2025-06-18")
                self.assertEqual(request.call_args.args[1]["Accept"], "application/json, text/event-stream")

    def test_runtime_mcp_rejects_reachability_identity_and_invalid_protocol(self):
        spec = {"kind": "runtime-mcp", "path": "/unused", "serverName": "browseros-neo"}
        for code, result, message in (
            (406, {}, "MCP initialize HTTP 406"),
            (200, {"error": {"code": -1}}, "MCP initialize failed"),
            (200, {"result": {"serverInfo": {"name": "other", "version": "0.0.104"},
                              "protocolVersion": "2025-06-18"}}, "unexpected MCP server identity"),
            (200, {"result": {"serverInfo": {"name": "browseros-neo", "version": "0.0.104"}}},
             "MCP protocol version unavailable"),
            (200, {"result": {"serverInfo": {"name": "browseros-neo"},
                              "protocolVersion": "2025-06-18"}}, "version unavailable"),
        ):
            with self.subTest(message=message):
                with patch.object(maintenance, "path") as path:
                    with patch.object(maintenance, "request", return_value=(code, json.dumps({"id": 1, **result}).encode())):
                        path.return_value.read_text.return_value = '{"url":"http://127.0.0.1:9010"}'
                        with self.assertRaisesRegex(ValueError, message):
                            maintenance.check(spec, {})
        with patch.object(maintenance, "path") as path, patch.object(maintenance, "request") as request:
            path.return_value.read_text.return_value = '{"url":"https://example.com"}'
            with self.assertRaisesRegex(ValueError, "unexpected runtime URL"):
                maintenance.check(spec, {})
            request.assert_not_called()

    def test_independent_mcp_service_reports_sparkle_drift(self):
        feed = b'''<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel><item>
        <sparkle:version>0.0.105</sparkle:version>
        <enclosure sparkle:os="macos" sparkle:arch="arm64" url="https://example.com/a.zip"/>
        <enclosure sparkle:os="macos" sparkle:arch="x86_64" url="https://example.com/b.zip"/>
        </item></channel></rss>'''
        result = {"id": 1, "result": {"protocolVersion": "2025-06-18",
                                       "serverInfo": {"name": "browseros-neo", "version": "0.0.104"}}}
        item = {"id": "browseros-neo-server",
                "checks": [{"name": "mcp-server", "kind": "runtime-mcp", "path": "/unused",
                            "serverName": "browseros-neo"}],
                "upstream": {"kind": "sparkle", "url": "https://example.com/server.xml"}}
        store = MagicMock()
        store.read.return_value = {}
        with patch.object(maintenance, "path") as path:
            with patch.object(maintenance, "invoke", return_value=""):
                with patch.object(maintenance, "request", side_effect=[(200, json.dumps(result).encode()), (200, feed)]):
                    path.return_value.read_text.return_value = '{"url":"http://127.0.0.1:9010"}'
                    observed = maintenance.inspect_item(item, {}, store)
        self.assertEqual(observed["installed"], "0.0.104")
        self.assertEqual(observed["latest"], "0.0.105")
        self.assertEqual(observed["alerts"], [{"state": "update_available", "installed": "0.0.104", "latest": "0.0.105"}])

    def test_external_upgrader_retries_transient_post_probe_before_rollback(self):
        item = {
            "id": "openclaw",
            "externalUpgrader": {"argv": ["/bin/true"], "rollbackArgv": ["/bin/false"]},
        }
        transient = {"installed": "2026.12.19", "alerts": [{"state": "probe_failed", "check": "ready"}]}
        settled = {"installed": "2026.12.19", "alerts": []}
        store = MagicMock()
        ok_proc = MagicMock(returncode=0, stdout="", stderr="")
        with patch.object(maintenance, "require_idle"), \
                patch.object(maintenance.subprocess, "run", return_value=ok_proc) as run_mock, \
                patch.object(maintenance, "inspect_item", side_effect=[transient, settled]) as inspect_mock, \
                patch.object(maintenance.time, "sleep") as sleep_mock:
            maintenance._run_external_upgrader({}, store, item, "2026.12.19")
        self.assertEqual(inspect_mock.call_count, 2)
        sleep_mock.assert_called_once_with(5)
        self.assertEqual(run_mock.call_count, 1)

    def test_maintain_until_idle_waits_for_deferred_busy_without_holding_lock(self):
        busy = {"actions": [{"component": "copilot-api", "result": "deferred_busy"}], "upgradedCount": 0}
        done = {"actions": [{"component": "copilot-api", "result": "upgraded"}], "upgradedCount": 1}
        with (
            patch.object(maintenance, "maintain", side_effect=[maintenance.Blocked("maintain is in use"), busy, done]) as maintain_mock,
            patch.object(maintenance.time, "sleep") as sleep_mock,
        ):
            res = maintenance.maintain_until_idle(
                {}, MagicMock(), only_component="copilot-api", wait_idle_sec=120, poll_sec=30
            )
        self.assertEqual(res, done)
        self.assertEqual(maintain_mock.call_count, 3)
        self.assertEqual(sleep_mock.call_count, 2)


if __name__ == "__main__":
    unittest.main()
