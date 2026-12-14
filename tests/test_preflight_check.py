import http.server
import sys
import threading
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import preflight_check  # noqa: E402


class _StubHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"status":"UP"}')
        elif self.path == "/auth-only":
            self.send_response(401)
            self.end_headers()
        elif self.path == "/down":
            self.send_response(502)
            self.end_headers()
        else:
            self.send_response(200)
            self.end_headers()


class PreflightCheckTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), _StubHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def test_reachable_200_and_401_pass(self) -> None:
        rc = preflight_check.main([
            "--url", f"http://127.0.0.1:{self.port}/auth-only",
            "--warmup-url", f"http://127.0.0.1:{self.port}",
            "--retries", "0",
        ])
        self.assertEqual(rc, 0)

    def test_gateway_502_fails_fast(self) -> None:
        rc = preflight_check.main([
            "--url", f"http://127.0.0.1:{self.port}/down",
            "--retries", "0",
        ])
        self.assertEqual(rc, 1)

    def test_empty_args_skips_cleanly(self) -> None:
        self.assertEqual(preflight_check.main([]), 0)


if __name__ == "__main__":
    unittest.main()
