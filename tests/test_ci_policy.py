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


if __name__ == "__main__":
    unittest.main()
