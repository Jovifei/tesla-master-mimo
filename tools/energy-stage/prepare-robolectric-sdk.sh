#!/usr/bin/env bash
set -euo pipefail

# Robolectric 4.16.1's SDK 28 used by the Android unit suite.
artifact='org/robolectric/android-all-instrumented/9-robolectric-4913185-2-i7/android-all-instrumented-9-robolectric-4913185-2-i7.jar'
digest='dbb1c88987b54cef3132695a1b4d2f4851ba06286a6fa7d15772f98fd1f0cdf7'
sdk="$1/$artifact"
mkdir -p "$(dirname "$sdk")"

verified() {
  printf '%s  %s\n' "$digest" "$1" | sha256sum --check --status
}

if [[ -f "$sdk" ]] && verified "$sdk"; then
  echo "Verified cached Robolectric SDK 28 SHA-256 $digest"
  exit 0
fi

download="$(mktemp "$sdk.download.XXXXXX")"
trap 'rm -f -- "$download"' EXIT
for repository in 'https://maven-central.storage-download.googleapis.com/maven2' 'https://repo.maven.apache.org/maven2'; do
  if curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 10 --max-time 120 --output "$download" "$repository/$artifact" &&
      verified "$download"; then
    mv -f -- "$download" "$sdk"
    echo "Verified Robolectric SDK 28 SHA-256 $digest from $repository"
    exit 0
  fi
  echo "Robolectric SDK could not be verified using $repository" >&2
done
exit 1
