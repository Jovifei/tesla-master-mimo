#!/usr/bin/env bash
# Hosted isolated build only. Never run this entrypoint on the owner's workstation.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]] || { echo 'This entrypoint is only for isolated GitHub Actions.' >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$root/android-evidence"
cd "$root/android"
git rev-parse HEAD HEAD^{tree} HEAD^ > "$root/android-evidence/SOURCE_HEAD.txt"
backup="$(mktemp)"
cp gradle.properties "$backup"
trap 'cp "$backup" gradle.properties; rm -f "$backup"' EXIT
python3 - <<'PY'
from pathlib import Path
import hashlib
p=Path('gradle.properties')
before=p.read_bytes()
keys={'systemProp.http.proxyHost','systemProp.http.proxyPort','systemProp.https.proxyHost','systemProp.https.proxyPort','systemProp.http.nonProxyHosts'}
after='\n'.join(line for line in before.decode().splitlines() if line.split('=',1)[0] not in keys)+'\n'
p.write_text(after)
Path('../android-evidence/CI_ENV_TRANSFORM.txt').write_text('disposable checkout only; remove workstation Gradle proxy keys\nsource_sha256='+hashlib.sha256(before).hexdigest()+'\nci_sha256='+hashlib.sha256(after.encode()).hexdigest()+'\n')
PY
# Provision the verified SDK once, before the competing JVM test downloads.
robolectric_repo="$RUNNER_TEMP/matelink-robolectric-maven"
bash "$root/tools/energy-stage/prepare-robolectric-sdk.sh" "$robolectric_repo" 2>&1 | tee "$root/android-evidence/robolectric-sdk.txt"
export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Dmaven.repo.local=$robolectric_repo"

free -m > "$root/android-evidence/RUNNER_MEMORY.txt"
# Existing date-format tests assert China-local presentation; make the runner explicit.
# This only affects disposable CI and does not change the owner's timezone.
export TZ=Asia/Shanghai
# One JVM avoids competing Gradle/Kotlin daemons exceeding runner memory.
# Maven Central may return 429 to short-lived hosted runner IPs. Retry only
# on a demonstrated 429 and keep every attempt log. Do not change repository,
# TLS, dependencies, compiler switches, or tests between attempts.
status=1
attempt_started="$root/android-evidence/.gradle-attempt-started"
for attempt in 1 2 3; do
  echo "full-gradle-attempt=$attempt" >> "$root/android-evidence/ATTEMPTS.txt"
  touch "$attempt_started"
  set +e
  bash ./gradlew :app:testDebugUnitTest :app:testReleaseUnitTest :app:lintDebug :app:lintRelease :app:assembleDebug :app:assembleRelease \
    --no-daemon --continue --max-workers=1 \
    -Dorg.gradle.jvmargs='-Xmx5g -XX:MaxMetaspaceSize=1g -XX:+UseSerialGC -Dfile.encoding=UTF-8' \
    -Pkotlin.compiler.execution.strategy=in-process \
    -PJOURVOLT_API_BASE_URL=https://api.teslalink.joviluma.com/ \
    -PJOURVOLT_AUTH_HOST=auth.teslalink.joviluma.com \
    -PMATELINK_PUBLIC_INFO_BASE_URL=https://auth.teslalink.joviluma.com \
    > "$root/android-evidence/gradle-attempt-$attempt.log" 2>&1
  status=$?
  set -e
  cp "$root/android-evidence/gradle-attempt-$attempt.log" "$root/android-evidence/gradle.log"
  if [[ "$status" == 0 ]]; then break; fi
  if [[ "$attempt" -lt 3 ]] && reason="$(python3 "$root/tools/energy-stage/android_dependency_retry.py" \
    "$attempt_started" "$root/android-evidence/gradle.log" app/build/test-results)"; then
    echo "dependency_rate_limited_429 attempt=$attempt $reason" >> "$root/android-evidence/ATTEMPTS.txt"
    sleep "$((attempt * 20))"
    continue
  fi
  break
done
printf '%s\n' "$status" > "$root/android-evidence/BUILD_EXIT.txt"
tail -n 90 "$root/android-evidence/gradle.log"
exit "$status"
