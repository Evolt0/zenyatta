#!/bin/sh
# These SHA-256 digests are from checksums.txt in the attested npm package
# @larksuite/cli@1.0.100 (its npm tarball contains a downloader, not a binary).
set -eu
version=1.0.100
[ "$(uname -s)" = Linux ] || { echo 'lark-cli image installer requires Linux' >&2; exit 1; }
case "$(uname -m)" in
    x86_64) arch=amd64; sha=cd7363f731c9e5dd2becd909837922cffea8aad229d581a84eb13c6aa0ce6808 ;;
    aarch64|arm64) arch=arm64; sha=166e95ffaec34f82123f50316480250329884c09e71a6f92313047e2c5c3fa5d ;;
    riscv64) arch=riscv64; sha=44ac87c24dab31c840abf0c7fe7cd7ad5b88b5b72b876c5fac866527b0d48022 ;;
    *) echo 'Unsupported lark-cli architecture' >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 300 --output archive.tgz \
    "https://github.com/larksuite/cli/releases/download/v$version/lark-cli-$version-linux-$arch.tar.gz"
printf '%s  archive.tgz\n' "$sha" | sha256sum -c -
tar -xzf archive.tgz lark-cli
install -m 0755 lark-cli /usr/local/bin/lark-cli
