#!/bin/sh
set -eu

plugin_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/plugin" && pwd)
battery_app="$plugin_dir/Vibe Key Battery.app/Contents"

npm --prefix "$plugin_dir/sdk" ci
xcrun clang "$plugin_dir/key_helper.c" -framework ApplicationServices -framework Carbon -o "$plugin_dir/key-helper"
xcrun swiftc "$plugin_dir/system_helper.swift" -o "$plugin_dir/system-helper"
xcrun swiftc "$plugin_dir/indicator_helper.swift" -o "$plugin_dir/indicator-helper"

mkdir -p "$battery_app/MacOS"
cp "$plugin_dir/battery_info.plist" "$battery_app/Info.plist"
xcrun swiftc "$plugin_dir/battery_status.swift" -o "$battery_app/MacOS/vibe-battery"
