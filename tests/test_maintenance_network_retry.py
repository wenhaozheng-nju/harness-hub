import importlib.util
import io
import json
from pathlib import Path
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


if __name__ == "__main__":
    unittest.main()
