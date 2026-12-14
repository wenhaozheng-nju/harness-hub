#!/bin/sh
set -eu
umask 077

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
copilot_home=${COPILOT_HOME:-"$HOME/.copilot"}
extension_dir="$copilot_home/extensions/harness-hub-steer"
mkdir -p "$extension_dir"
stage=$(/usr/bin/mktemp "$extension_dir/.extension.XXXXXX")
trap 'rm -f -- "$stage"' EXIT
/usr/bin/install -m 600 "$script_dir/copilot-desktop-extension.mjs" "$stage"
mv -f "$stage" "$extension_dir/extension.mjs"
printf 'Copilot extension installed at %s\n' "$extension_dir/extension.mjs"
