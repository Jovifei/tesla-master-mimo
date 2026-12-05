"""Classify an Android CI failure before spending another full build attempt."""

import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROBOLECTRIC_429 = re.compile(
    r"HTTP response code: 429 for URL: "
    r"https://(?:repo1\.maven\.org|repo\.maven\.apache\.org)/maven2/org/robolectric/"
)
TEST_TASK = re.compile(r"^Execution failed for task ':app:(test(?:Debug|Release)UnitTest)'\.")
FAILURE_SECTION = re.compile(
    r"^\* What went wrong:\s*\n(.*?)(?=^\* Try:|^BUILD FAILED|\Z)", re.MULTILINE | re.DOTALL
)


def gradle_terminal_causes(section):
    # Gradle prints nested causes with indentation and a leading >.
    causes = re.findall(r"^([ \t]*)> (.+)$", section, re.MULTILINE)
    return [
        message
        for index, (indent, message) in enumerate(causes)
        if index + 1 == len(causes) or len(causes[index + 1][0]) <= len(indent)
    ]


def retry_reason(reports, started_ns, console):
    failures = {}
    for report in reports.glob("*/TEST-*.xml"):
        if report.stat().st_mtime_ns <= started_ns:
            continue
        for entry in ET.parse(report).iter():
            if entry.tag not in ("failure", "error"):
                continue
            message = entry.get("message", "") + "\n" + "".join(entry.itertext())
            if not ROBOLECTRIC_429.search(message):
                return None
            task = report.parent.name
            failures[task] = failures.get(task, 0) + 1

    sections = FAILURE_SECTION.findall(console)
    if not sections:
        return None
    matching_tasks = set()
    gradle_failures = 0
    for section in sections:
        task = TEST_TASK.match(section)
        terminal = gradle_terminal_causes(section)
        if task and task[1] in failures and terminal and all(
            cause.startswith("There were failing tests.") for cause in terminal
        ):
            matching_tasks.add(task[1])
        elif "Could not resolve" in section and terminal and all(
            set(re.findall(r"Received status code (\d{3}) from server", cause)) == {"429"}
            for cause in terminal
        ):
            gradle_failures += 1
        else:
            return None
    if matching_tasks != failures.keys():
        return None
    return f"robolectric_junit_failures={sum(failures.values())} gradle_dependency_failures={gradle_failures}"


if __name__ == "__main__":
    marker, log, reports = map(Path, sys.argv[1:])
    try:
        reason = retry_reason(reports, marker.stat().st_mtime_ns, log.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ET.ParseError):
        reason = None
    if not reason:
        sys.exit(1)
    print(reason)
