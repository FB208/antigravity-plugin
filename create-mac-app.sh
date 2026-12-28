#!/bin/bash
set -euo pipefail

# 在 macOS 应用程序目录创建原生 "Antigravity (Plugin).app" 启动器：
# 复用 Antigravity 官方图标，无终端窗口后台启动，可直接从聚焦搜索打开或拖入程序坞 (Dock)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAUNCH_SCRIPT="$SCRIPT_DIR/launch-antigravity.sh"
chmod +x "$LAUNCH_SCRIPT"

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.nodenv/shims:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.fnm/current/bin:$PATH"
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  NODE_BIN="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
fi

if [ -w "/Applications" ]; then
  TARGET_BASE="/Applications"
else
  TARGET_BASE="$HOME/Applications"
  mkdir -p "$TARGET_BASE"
fi

APP_NAME="Antigravity (Plugin)"
APP_DIR="$TARGET_BASE/$APP_NAME.app"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

# 尝试复用本机 Antigravity 官方图标
ICON_NAME=""
for SRC_APP in "/Applications/Antigravity.app" "$HOME/Applications/Antigravity.app"; do
  if [ -d "$SRC_APP/Contents/Resources" ]; then
    PLIST_ICON="$(/usr/libexec/PlistBuddy -c "Print :CFBundleIconFile" "$SRC_APP/Contents/Info.plist" 2>/dev/null || true)"
    if [ -n "$PLIST_ICON" ]; then
      [[ "$PLIST_ICON" != *.icns ]] && PLIST_ICON="$PLIST_ICON.icns"
      if [ -f "$SRC_APP/Contents/Resources/$PLIST_ICON" ]; then
        cp "$SRC_APP/Contents/Resources/$PLIST_ICON" "$APP_DIR/Contents/Resources/$PLIST_ICON"
        ICON_NAME="$PLIST_ICON"
        break
      fi
    fi
    FIRST_ICNS="$(find "$SRC_APP/Contents/Resources" -maxdepth 1 -name '*.icns' 2>/dev/null | head -n 1 || true)"
    if [ -n "$FIRST_ICNS" ]; then
      ICON_NAME="$(basename "$FIRST_ICNS")"
      cp "$FIRST_ICNS" "$APP_DIR/Contents/Resources/$ICON_NAME"
      break
    fi
  fi
done

ICON_XML=""
if [ -n "$ICON_NAME" ]; then
  ICON_XML="  <key>CFBundleIconFile</key>
  <string>$ICON_NAME</string>"
fi

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>$APP_NAME</string>
  <key>CFBundleDisplayName</key>
  <string>$APP_NAME</string>
  <key>CFBundleIdentifier</key>
  <string>local.antigravity.plugin.launcher</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>LSUIElement</key>
  <true/>
$ICON_XML
</dict>
</plist>
EOF

cat > "$APP_DIR/Contents/MacOS/launcher" <<EOF
#!/bin/bash
export AGY_NODE_BIN="$NODE_BIN"
exec "$LAUNCH_SCRIPT"
EOF
chmod +x "$APP_DIR/Contents/MacOS/launcher"
touch "$APP_DIR"

echo "[OK] 已创建启动器：$APP_DIR"
echo "     可直接在「应用程序」/ Spotlight 中打开，或拖入程序坞 (Dock) 一键启动。"
