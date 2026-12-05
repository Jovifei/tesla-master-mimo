import os
import tempfile
import unittest
from pathlib import Path

from android_dependency_retry import retry_reason


def failure_section(task, detail="> There were failing tests."):
    return f"* What went wrong:\nExecution failed for task ':app:{task}'.\n{detail}\n\n* Try:\n"


class AndroidDependencyRetryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.reports = Path(temp.name)

    def result(self, content, modified=20):
        report = self.reports / "testDebugUnitTest" / "TEST-example.xml"
        report.parent.mkdir(exist_ok=True)
        report.write_text(f"<testsuite><testcase>{content}</testcase></testsuite>", encoding="utf-8")
        os.utime(report, (modified, modified))

    def maven_429(self, host="repo.maven.apache.org"):
        return f"HTTP response code: 429 for URL: https://{host}/maven2/org/robolectric/example.jar"

    def reason(self, console=None):
        return retry_reason(self.reports, 10_000_000_000, console or failure_section("testDebugUnitTest"))

    def test_matches_both_maven_hosts_in_current_failure(self):
        for host in ("repo1.maven.org", "repo.maven.apache.org"):
            with self.subTest(host=host):
                self.result(f"<failure>{self.maven_429(host)}</failure>")
                self.assertEqual(self.reason(), "robolectric_junit_failures=1 gradle_dependency_failures=0")

    def test_ignores_stale_report(self):
        self.result(f"<failure>{self.maven_429()}</failure>", modified=5)
        self.assertIsNone(self.reason())

    def test_ignores_rate_limit_in_test_output(self):
        self.result(f"<failure>unrelated assertion</failure><system-out>{self.maven_429()}</system-out>")
        self.assertIsNone(self.reason())

    def test_keeps_unrelated_failure_in_same_attempt(self):
        self.result(f"<failure>{self.maven_429()}</failure><error>unrelated setup failure</error>")
        self.assertIsNone(self.reason())

    def test_keeps_lint_failure_in_same_attempt(self):
        self.result(f"<failure>{self.maven_429()}</failure>")
        self.assertIsNone(self.reason(failure_section("testDebugUnitTest") + failure_section("lintRelease")))

    def test_ignores_other_http_errors_and_hosts(self):
        for message in (self.maven_429().replace("429", "403"), self.maven_429("example.invalid")):
            with self.subTest(message=message):
                self.result(f"<failure>{message}</failure>")
                self.assertIsNone(self.reason())

    def test_retries_confirmed_gradle_dependency_rate_limit(self):
        console = failure_section("compileDebugKotlin", "> Could not resolve artifact. Received status code 429 from server.")
        self.assertEqual(self.reason(console), "robolectric_junit_failures=0 gradle_dependency_failures=1")


    def test_rejects_mixed_gradle_causes_in_one_task(self):
        for other in ("Received status code 403 from server.", "TLS certificate check failed."):
            with self.subTest(other=other):
                console = failure_section(
                    "compileDebugKotlin",
                    "> Could not resolve dependencies.\n"
                    "   > Could not retrieve one artifact.\n"
                    "      > Received status code 429 from server.\n"
                    "   > Could not retrieve another artifact.\n"
                    f"      > {other}",
                )
                self.assertIsNone(self.reason(console))

    def test_rejects_unrelated_cause_in_robolectric_test_task(self):
        self.result(f"<failure>{self.maven_429()}</failure>")
        console = failure_section(
            "testDebugUnitTest",
            "> There were failing tests.\n> Another test execution problem.",
        )
        self.assertIsNone(self.reason(console))


if __name__ == "__main__":
    unittest.main()
