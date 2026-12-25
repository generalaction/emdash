#!/bin/sh
set -eu

default_base_url=https://releases.emdash.sh/workspace-server
base_url=$default_base_url
version=
sha256=

fail() {
  code=$1
  shift
  printf 'workspace-server install: %s\n' "$*" >&2
  exit "$code"
}

require_value() {
  option=$1
  value=${2-}
  [ -n "$value" ] || fail 42 "$option requires a value"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --base-url)
      require_value "$1" "${2-}"
      base_url=$2
      shift 2
      ;;
    --base-url=*)
      base_url=${1#*=}
      require_value --base-url "$base_url"
      shift
      ;;
    --version)
      require_value "$1" "${2-}"
      version=$2
      shift 2
      ;;
    --version=*)
      version=${1#*=}
      require_value --version "$version"
      shift
      ;;
    --sha256)
      require_value "$1" "${2-}"
      sha256=$2
      shift 2
      ;;
    --sha256=*)
      sha256=${1#*=}
      require_value --sha256 "$sha256"
      shift
      ;;
    *)
      fail 42 "unknown option '$1'"
      ;;
  esac
done

base_url=${base_url%/}
case "$base_url" in
  https://* | http://* | file://*) ;;
  *) fail 41 "base URL must use https, http, or file" ;;
esac
[ -n "$version" ] || fail 42 "--version is required"

case "$(uname -s 2>/dev/null || true)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail 40 "workspace-server installation is only supported on Linux and macOS" ;;
esac

machine=$(uname -m 2>/dev/null || true)
case "$os/$machine" in
  linux/x86_64 | linux/amd64) arch=x64 ;;
  linux/aarch64 | linux/arm64) arch=arm64 ;;
  darwin/arm64) arch=arm64 ;;
  darwin/*) fail 40 "workspace-server macOS artifacts are only published for Apple silicon (arm64)" ;;
  *) fail 40 "unsupported Linux architecture" ;;
esac

if [ "$os" = linux ]; then
  libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
  case "$libc" in
    glibc\ *) ;;
    *) fail 40 "workspace-server Linux artifacts require glibc" ;;
  esac
fi

# Linux hosts are assumed to carry GNU coreutils and GNU tar (the glibc check
# above already rules out busybox-based distributions). macOS ships BSD tools:
# no sha256sum, a tar that rejects --warning, and an mv without -T.
verify_checksum() {
  if [ "$os" = darwin ]; then
    printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >/dev/null
  else
    printf '%s  %s\n' "$1" "$2" | sha256sum -c - >/dev/null
  fi
}

extract_archive() {
  if [ "$os" = darwin ]; then
    set --
  else
    # Darwin archives carry pax headers that GNU tar would otherwise report.
    set -- --warning=no-unknown-keyword
  fi
  tar \
    --extract \
    --gzip \
    --file "$archive" \
    --strip-components=1 \
    --directory "$staging" \
    "$@"
}

# Atomically point $current_link at $next_link's target. BSD mv has no -T and
# would move the new link *into* the directory that current already resolves
# to, so macOS renames through the artifact's own Node runtime instead.
replace_current_link() {
  if [ "$os" = darwin ]; then
    [ -x "$version_dir/node" ] || fail 42 "artifact runtime is missing"
    "$version_dir/node" \
      --input-type=module -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' \
      "$next_link" "$current_link"
  else
    mv -Tf -- "$next_link" "$current_link"
  fi
}

download() {
  source_url=$1
  destination=$2
  if command -v curl >/dev/null 2>&1; then
    curl -fL --output "$destination" -- "$source_url"
    return
  fi
  case "$source_url" in
    https://* | http://*)
      if command -v wget >/dev/null 2>&1; then
        wget -O "$destination" -- "$source_url"
        return
      fi
      ;;
  esac
  fail 41 "curl or wget is required to download workspace-server files"
}

temporary_metadata=${TMPDIR:-/tmp}/emdash-workspace-server-metadata-$$
cleanup_metadata() {
  rm -f -- "$temporary_metadata"
}
trap cleanup_metadata EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if ! printf '%s\n' "$version" |
  grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?(\+[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$'; then
  fail 41 "invalid workspace-server version '$version'"
fi

artifact=emdash-workspace-server-$version-$os-$arch.tar.gz
artifact_url=$base_url/$version/$artifact
if [ -z "$sha256" ]; then
  if ! download "$artifact_url.sha256" "$temporary_metadata"; then
    fail 41 "could not download the checksum for $artifact"
  fi
  sha256=$(awk -v expected="$artifact" '
    NF == 2 {
      name = $2
      sub(/^\*/, "", name)
      if (name == expected) {
        print $1
        exit
      }
    }
  ' "$temporary_metadata")
fi
sha256=$(printf '%s' "$sha256" | tr 'A-F' 'a-f')
if ! printf '%s\n' "$sha256" | grep -Eq '^[a-f0-9]{64}$'; then
  fail 41 "invalid checksum for $artifact"
fi

case "${HOME-}" in
  /*) ;;
  *) fail 42 "HOME must be an absolute path" ;;
esac

root=$HOME/.emdash/workspace-server
versions_dir=$root/versions
version_dir=$versions_dir/$version
launcher=$version_dir/bin/emdash-workspace-server
current_link=$root/current
staging_dir=$root/staging
staging=$staging_dir/.install-$version-$$
staging_launcher=$staging/bin/emdash-workspace-server
archive=$staging_dir/$artifact.$$
next_link=$root/.current-$version-$$
run_dir=$root/run
lock=$root/install.lock
lock_pid_file=$lock/pid

cleanup_metadata
trap - EXIT HUP INT TERM

mkdir -p -- "$root"
attempt=0
while :; do
  if [ -r "$lock_pid_file" ]; then
    lock_pid=$(cat "$lock_pid_file" 2>/dev/null || true)
  else
    lock_pid=
  fi
  stale_lock=
  if [ -n "$lock_pid" ] && ! kill -0 "$lock_pid" 2>/dev/null; then
    stale_lock=$lock.stale.$$.$attempt
  elif [ -z "$lock_pid" ] && find "$lock" -prune -mmin +1 -print 2>/dev/null | grep -q .; then
    stale_lock=$lock.stale.$$.$attempt
  fi
  if [ -n "$stale_lock" ] && mv -- "$lock" "$stale_lock" 2>/dev/null; then
    moved_pid=
    if [ -r "$stale_lock/pid" ]; then
      moved_pid=$(cat "$stale_lock/pid" 2>/dev/null || true)
    fi
    if [ "$moved_pid" = "$lock_pid" ] && { [ -z "$moved_pid" ] || ! kill -0 "$moved_pid" 2>/dev/null; }; then
      rm -rf -- "$stale_lock"
    else
      mv -- "$stale_lock" "$lock" 2>/dev/null || rm -rf -- "$stale_lock"
    fi
    continue
  fi

  lock_candidate_name=.install-lock-$$.$attempt
  lock_candidate=$root/$lock_candidate_name
  if mkdir "$lock_candidate" 2>/dev/null && printf '%s\n' "$$" > "$lock_candidate/pid"; then
    if mv -- "$lock_candidate" "$lock" 2>/dev/null &&
      [ "$(cat "$lock_pid_file" 2>/dev/null || true)" = "$$" ]; then
      break
    fi
    # When an incumbent lock exists, mv places the candidate inside it. Remove only that
    # candidate and retry without disturbing the incumbent.
    rm -rf -- "$lock_candidate" "$lock/$lock_candidate_name"
  else
    rm -rf -- "$lock_candidate"
  fi

  stale_lock=
  if [ -n "$lock_pid" ] && ! kill -0 "$lock_pid" 2>/dev/null; then
    stale_lock=$lock.stale.$$.$attempt
  elif [ -z "$lock_pid" ] && find "$lock" -prune -mmin +1 -print 2>/dev/null | grep -q .; then
    stale_lock=$lock.stale.$$.$attempt
  fi
  if [ -n "$stale_lock" ] && mv -- "$lock" "$stale_lock" 2>/dev/null; then
    moved_pid=
    if [ -r "$stale_lock/pid" ]; then
      moved_pid=$(cat "$stale_lock/pid" 2>/dev/null || true)
    fi
    if [ "$moved_pid" = "$lock_pid" ] && { [ -z "$moved_pid" ] || ! kill -0 "$moved_pid" 2>/dev/null; }; then
      rm -rf -- "$stale_lock"
    else
      mv -- "$stale_lock" "$lock" 2>/dev/null || rm -rf -- "$stale_lock"
    fi
    continue
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 120 ]; then
    fail 42 "timed out waiting for install lock"
  fi
  sleep 0.05
done

printf '%s\n' "$$" > "$lock_pid_file"
release_lock() {
  if [ "$(cat "$lock_pid_file" 2>/dev/null || true)" != "$$" ]; then
    return
  fi
  released_lock=$lock.released.$$
  if mv -- "$lock" "$released_lock" 2>/dev/null; then
    rm -rf -- "$released_lock"
  fi
}
cleanup() {
  rm -rf -- "$staging" "$archive" "$next_link"
  release_lock
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p -- "$versions_dir" "$staging_dir" "$run_dir"

current_target=$(readlink "$current_link" 2>/dev/null || true)
if { [ "$current_target" = "versions/$version" ] || [ "$current_target" = "$version_dir" ]; } &&
  [ -x "$launcher" ]; then
  exit 0
fi

rm -f -- "$next_link"
if [ -d "$version_dir" ]; then
  if [ ! -x "$launcher" ]; then
    fail 42 "existing workspace-server $version installation is incomplete"
  fi
  ln -s -- "versions/$version" "$next_link"
  replace_current_link
  exit 0
fi

rm -rf -- "$staging" "$archive"
mkdir -p -- "$staging"
if ! download "$artifact_url" "$archive"; then
  fail 41 "could not download $artifact"
fi
if ! verify_checksum "$sha256" "$archive"; then
  fail 41 "checksum verification failed for $artifact"
fi
if ! extract_archive; then
  fail 42 "could not extract $artifact"
fi
if [ ! -x "$staging_launcher" ]; then
  fail 42 "artifact launcher is missing"
fi

mv -- "$staging" "$version_dir"
ln -s -- "versions/$version" "$next_link"
replace_current_link
