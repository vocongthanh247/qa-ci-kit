import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import ci_policy  # noqa: E402


class CiPolicyTest(unittest.TestCase):
    def test_schedule_ignores_commit_smoke_and_target_directives(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "schedule",
                "CI_COMMIT_MESSAGE": "ci: smoke verify [ci:smoke] [ci:chatbox]",
            }
        )
        self.assertEqual(policy.suite, "full")
        self.assertEqual(policy.suite_reason, "schedule_default")
        self.assertEqual(policy.targets, ())
        self.assertTrue(policy.ignore_diff)

    def test_schedule_allows_explicit_env_override(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "schedule",
                "CI_SUITE": "smoke",
                "TARGET_MODULES": "chatbox, g-connect",
                "CI_COMMIT_MESSAGE": "feat: normal commit",
            }
        )
        self.assertEqual(policy.suite, "smoke")
        self.assertEqual(policy.suite_reason, "env:CI_SUITE=smoke")
        self.assertEqual(policy.targets, ("chatbox", "gconnect"))
        self.assertTrue(policy.ignore_diff)

    def test_web_trigger_defaults_to_full_all(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "web",
                "CI_COMMIT_MESSAGE": "fix: quick tweak [ci:smoke] [ci:gconnect]",
            }
        )
        self.assertEqual(policy.suite, "full")
        self.assertEqual(policy.targets, ())
        self.assertTrue(policy.ignore_diff)

    def test_push_defaults_to_smoke_with_git_diff(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "push",
                "CI_COMMIT_MESSAGE": "fix(chatbox): update modal locator",
            }
        )
        self.assertEqual(policy.suite, "smoke")
        self.assertEqual(policy.targets, ())
        self.assertFalse(policy.ignore_diff)

    def test_push_commit_ci_full_without_targets_does_not_pollute_targets(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "push",
                "CI_COMMIT_MESSAGE": "test: run full regression [ci:full]",
            }
        )
        self.assertEqual(policy.suite, "full")
        self.assertEqual(policy.targets, ())
        self.assertFalse(policy.ignore_diff)

    def test_push_commit_with_suite_and_target_directives(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "push",
                "CI_COMMIT_MESSAGE": "ci: verify [ci:full] [ci:gconnect, chatbox]",
            }
        )
        self.assertEqual(policy.suite, "full")
        self.assertEqual(policy.targets, ("gconnect", "chatbox"))
        self.assertTrue(policy.ignore_diff)

    def test_target_modules_all_alias_runs_all(self) -> None:
        policy = ci_policy.resolve_policy(
            env={
                "CI_PIPELINE_SOURCE": "push",
                "TARGET_MODULES": "all",
            }
        )
        self.assertEqual(policy.targets, ())
        self.assertTrue(policy.ignore_diff)

    def test_concurrency_auto_sizing_by_host_hardware(self) -> None:
        self.assertEqual(ci_policy.resolve_concurrency("api", env={}, cpu_cores=12, ram_gb=24)[0], 8)
        self.assertEqual(ci_policy.resolve_concurrency("api", env={}, cpu_cores=4, ram_gb=8)[0], 4)
        self.assertEqual(ci_policy.resolve_concurrency("web", env={}, cpu_cores=10, ram_gb=16)[0], 5)
        self.assertEqual(ci_policy.resolve_concurrency("web", env={}, cpu_cores=16, ram_gb=32)[0], 8)
        self.assertEqual(ci_policy.resolve_concurrency("web", env={}, cpu_cores=4, ram_gb=4)[0], 1)
        self.assertEqual(ci_policy.resolve_concurrency("mobile", env={}, cpu_cores=16, ram_gb=32)[0], 1)

    def test_concurrency_respects_explicit_env_override(self) -> None:
        self.assertEqual(ci_policy.resolve_concurrency("api", env={"API_THREADS": "6"}, cpu_cores=2, ram_gb=4)[0], 6)
        self.assertEqual(ci_policy.resolve_concurrency("web", env={"PW_WORKERS": "3"}, cpu_cores=16, ram_gb=32)[0], 3)


if __name__ == "__main__":
    unittest.main()
