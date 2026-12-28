import json
import subprocess
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

import server


class BridgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server.BridgeHandler.bridge_token = "synthetic-bridge-token-at-least-32-characters"
        server.BridgeHandler.st_token = "synthetic-st-token-at-least-32-characters"
        cls.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.BridgeHandler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.httpd.server_port}/v1/operation"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=2)

    def post(self, payload, authorized=True):
        headers = {"Content-Type": "application/json"}
        if authorized:
            headers["Authorization"] = "Bearer synthetic-bridge-token-at-least-32-characters"
        request = urllib.request.Request(self.url, json.dumps(payload).encode(), headers, method="POST")
        try:
            response = urllib.request.urlopen(request, timeout=3)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def test_auth_and_operation_allowlist(self):
        self.assertEqual(self.post({"kind": "st_catalog"}, authorized=False)[0], 401)
        self.assertEqual(self.post({"kind": "st_call", "request": {"operation": "delete_student"}})[0], 403)
        self.assertEqual(self.post({"kind": "wcg", "command": "draft-package", "apply": True})[0], 403)
        self.assertEqual(self.post({"kind": "wcg", "command": ["search"]})[0], 403)

    def test_catalog_and_business_request(self):
        catalog = {"operations": [{"name": "list_work"}, {"name": "delete_student"}],
                   "requestSchema": {"oneOf": [
                       {"properties": {"operation": {"const": "list_work"}}},
                       {"properties": {"operation": {"const": "delete_student"}}},
                   ]}}
        with patch.object(server, "_st_request", return_value=(200, catalog)):
            status, result = self.post({"kind": "st_catalog"})
        self.assertEqual(status, 200)
        self.assertEqual([item["name"] for item in result["operations"]], ["list_work"])
        self.assertEqual(len(result["requestSchema"]["oneOf"]), 1)
        request = {"operation": "list_work", "semesterId": "synthetic-semester"}
        with patch.object(server, "_st_request", return_value=(200, {"state": "completed"})) as upstream:
            self.assertEqual(self.post({"kind": "st_call", "request": request})[0], 200)
        upstream.assert_called_once_with("POST", server.BridgeHandler.st_token, request)

    def test_wcg_draft_package_is_preview_only(self):
        package = {"contractVersion": "student-track.wecom-draft-package.v1", "packageId": "synthetic"}
        fake = subprocess.CompletedProcess([], 0, b'{"ok":true}', b"")
        with patch.dict(server.os.environ, {"WCG_AGENT_PATH": __file__}), patch.object(server.subprocess, "run", return_value=fake) as runner:
            status, result = self.post({"kind": "wcg", "command": "draft-package-preview", "package": package})
        self.assertEqual(status, 200)
        self.assertTrue(result["ok"])
        args = runner.call_args.args[0]
        self.assertIn("draft-package", args)
        self.assertNotIn("--apply", args)
        self.assertEqual(json.loads(runner.call_args.kwargs["input"]), package)


if __name__ == "__main__":
    unittest.main()
