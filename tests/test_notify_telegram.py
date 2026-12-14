import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import notify_telegram  # noqa: E402


class NotifyTelegramClassifyTest(unittest.TestCase):
    def test_security_gate_job(self) -> None:
        cat, _ = notify_telegram.classify_job("secret-scan", "script_failure", "gitleaks found leak")
        self.assertEqual(cat, "security")

    def test_standards_hygiene_failure(self) -> None:
        trace = "Repository hygiene check failed\n- [no-hardcode] tests/foo.spec.ts"
        cat, detail = notify_telegram.classify_job("generate-ci", "script_failure", trace)
        self.assertEqual(cat, "standards")
        self.assertIn("no-hardcode", detail)

    def test_maven_test_failure_is_not_classified_as_build(self) -> None:
        trace = (
            "[ERROR] Tests run: 26, Failures: 3, Errors: 0, Skipped: 0\n"
            "[INFO] BUILD FAILURE\n"
            "[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.5.6:test"
        )
        cat, detail = notify_telegram.classify_job("portal-gconnect-verify", "script_failure", trace)
        self.assertEqual(cat, "tests")
        self.assertIn("3 failed of 26 run", detail)

    def test_maven_compile_error_is_build(self) -> None:
        trace = "[ERROR] COMPILATION ERROR :\n[INFO] BUILD FAILURE\n"
        cat, _ = notify_telegram.classify_job("portal-gconnect-verify", "script_failure", trace)
        self.assertEqual(cat, "build")

    def test_playwright_test_failure_is_tests(self) -> None:
        trace = "  2 failed\n  18 passed (12.4s)\n"
        cat, detail = notify_telegram.classify_job("ui-chatbox-verify", "script_failure", trace)
        self.assertEqual(cat, "tests")
        self.assertEqual(detail, "2 failed / 18 passed")

    def test_preflight_failure_is_infra(self) -> None:
        trace = "[PREFLIGHT_FAILED] Target unreachable https://qc.example.test -> HTTP 502 (320ms)\n"
        cat, detail = notify_telegram.classify_job("portal-gconnect-verify", "script_failure", trace)
        self.assertEqual(cat, "infra")
        self.assertIn("HTTP 502", detail)

    def test_setup_abort_with_env_error(self) -> None:
        trace = "ConfigurationError: Missing required configuration BASE_URL"
        suite = {"success_count": 0, "skipped_count": 12, "failed_count": 1, "error_count": 0}
        cat, _ = notify_telegram.classify_job("ui-g-connect-verify", "script_failure", trace, suite)
        self.assertEqual(cat, "env")

    def test_runner_system_failure_is_infra(self) -> None:
        cat, detail = notify_telegram.classify_job("ui-chatbox-verify", "runner_system_failure", "")
        self.assertEqual(cat, "infra")
        self.assertEqual(detail, "runner_system_failure")


if __name__ == "__main__":
    unittest.main()
