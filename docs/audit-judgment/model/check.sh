#!/usr/bin/env bash
# Model-check the two small models of the verdict engine: VerdictDesk.tla (the signed-verdict desk) and
# DecideOnce.tla (one deal and stage in the adjudicator service).
#
# Exits 0 iff
#   - each model's safety.cfg passes (TLC finds no violation),
#   - every broken/*.cfg fails with TLC output matching its "\* expect:" line, so each property bites, and
#   - every witness in reach.list is reached (TLC refutes "this never happens").
#
# Same tools and pins as formal/check.sh: TLC from tla2tools.jar and, when no working java is on PATH or in
# JAVA_HOME, a pinned Eclipse Temurin JRE, both sha256-checked. They go to .tools/ here (gitignored); logs go to
# reports/formal-judgment/.
#
# Usage: docs/audit-judgment/model/check.sh [name-filter]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
tools="$here/.tools"
logs="$root/reports/formal-judgment"
filter="${1:-}"

TLA_VERSION="v1.7.4"
TLA_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

JRE_TAG="jdk-21.0.13+9"
JRE_TAG_URL="jdk-21.0.13%2B9"
fetch() { # url dest sha
  curl -sSLf --retry 3 -o "$2.part" "$1"
  local got
  got="$(sha256 "$2.part")"
  if [ "$got" != "$3" ]; then
    rm -f "$2.part"
    echo "checksum mismatch for $1: got $got, want $3" >&2
    exit 2
  fi
  mv "$2.part" "$2"
}
mkdir -p "$tools" "$logs" "$here/.reach"
jar="$tools/tla2tools-$TLA_VERSION.jar"
if [ ! -f "$jar" ]; then
  echo "fetching tla2tools.jar $TLA_VERSION"
  fetch "https://github.com/tlaplus/tlaplus/releases/download/$TLA_VERSION/tla2tools.jar" "$jar" "$TLA_SHA256"
fi

if [ -n "${JAVA_HOME:-}" ] && "$JAVA_HOME/bin/java" -version >/dev/null 2>&1; then
  JAVA="$JAVA_HOME/bin/java"
elif command -v java >/dev/null 2>&1 && java -version >/dev/null 2>&1; then
  JAVA="java"
else
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) jre_os=mac; jre_arch=aarch64; jre_sha=225bab0a09491ef06835488cd942f5d2befa9a0410a2484f0c8bbcf7506ec09a ;;
    Darwin-x86_64) jre_os=mac; jre_arch=x64; jre_sha=c909674b1c10c261b9a3fb7e9c0efebd303e33f88a4fe84be7135b5e2d711f89 ;;
    Linux-x86_64) jre_os=linux; jre_arch=x64; jre_sha=a535a1df9c6284d9618872984e026ae0352d1f7e9e0605425c0e6114f47351dd ;;
    Linux-aarch64) jre_os=linux; jre_arch=aarch64; jre_sha=b1734db7ade49c3f6acc6ae06233b8c2dd90e3e2f00f67000ae1c972aaa64d8c ;;
    *) echo "no java on PATH and no pinned JRE for $(uname -s)-$(uname -m); install Java 11+ and retry" >&2; exit 2 ;;
  esac
  jre_dir="$tools/jre-$JRE_TAG-$jre_os-$jre_arch"
  if [ ! -d "$jre_dir" ]; then
    file="OpenJDK21U-jre_${jre_arch}_${jre_os}_hotspot_${JRE_TAG#jdk-}.tar.gz"
    file="${file/+/_}"
    echo "fetching Temurin JRE $JRE_TAG ($jre_os/$jre_arch)"
    fetch "https://github.com/adoptium/temurin21-binaries/releases/download/$JRE_TAG_URL/$file" "$tools/$file" "$jre_sha"
    mkdir -p "$jre_dir.part"
    tar -xzf "$tools/$file" -C "$jre_dir.part"
    rm -f "$tools/$file"
    mv "$jre_dir.part" "$jre_dir"
  fi
  JAVA="$(find "$jre_dir" -type f -path '*/bin/java' | head -n 1)"
fi

failures=0
ran=0
printf '%-52s %-7s %10s %6s %8s\n' config result distinct depth wall

run() { # name module cfg mode(pass|bites|reached) [expect]
  local name="$1" module="$2" cfg="$3" mode="$4" expect="${5:-}"
  case "$name" in *"$filter"*) ;; *) return 0 ;; esac
  ran=$((ran + 1))
  local log="$logs/${name//\//-}.log"
  local meta="$logs/states/${name//\//-}"
  rm -rf "$meta"
  local start end rc
  start="$(date +%s)"
  set +e
  "$JAVA" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -deadlock -workers 2 -cleanup \
    -metadir "$meta" -config "$cfg" "$here/$module.tla" >"$log" 2>&1
  rc=$?
  set -e
  end="$(date +%s)"
  rm -rf "$meta"
  local distinct depth result ok
  distinct="$(sed -n 's/.* \([0-9][0-9]*\) distinct states found.*/\1/p' "$log" | tail -n 1)"
  depth="$(sed -n 's/.*depth of the complete state graph search is \([0-9][0-9]*\).*/\1/p' "$log" | tail -n 1)"
  if [ "$mode" = pass ]; then
    ok=pass
    if [ "$rc" = 0 ] && grep -q 'Model checking completed. No error has been found.' "$log"; then result=pass; else result=FAIL; fi
  else
    ok="$mode"
    if [ "$mode" = bites ]; then expect="$(sed -n 's/^\\\* expect: //p' "$cfg" | head -n 1)"; fi
    if [ -z "$expect" ]; then result=NOEXP
    elif [ "$rc" != 0 ] && grep -Eq "$expect" "$log"; then result="$mode"
    else result=MISSED; fi
  fi
  printf '%-52s %-7s %10s %6s %7ss\n' "$name" "$result" "${distinct:--}" "${depth:--}" "$((end - start))"
  if [ "$result" != "$ok" ]; then
    failures=$((failures + 1))
    echo "  see $log" >&2
  fi
}

for module in VerdictDesk DecideOnce; do
  dir="$here/$module"
  run "$module/safety" "$module" "$dir/safety.cfg" pass
  for cfg in "$dir"/broken/*.cfg; do
    run "$module/broken/$(basename "$cfg" .cfg)" "$module" "$cfg" bites
  done
  while read -r m witness; do
    [ "$m" = "$module" ] || continue
    cfg="$here/.reach/$module-$witness.cfg"
    sed -e '/^INVARIANTS/,$d' "$dir/safety.cfg" >"$cfg"
    printf 'INVARIANTS\n  %s\n' "$witness" >>"$cfg"
    run "$module/reach/$witness" "$module" "$cfg" reached "Invariant $witness is violated"
  done < <(grep -v '^#' "$here/reach.list")
done

echo "$ran configs, $failures not as expected"
[ "$failures" = 0 ] && [ "$ran" -gt 0 ]
