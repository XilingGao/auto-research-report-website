#!/usr/bin/env bash
set -euo pipefail

if [[ $(uname -sm) != 'Linux x86_64' ]]; then
  echo 'Run the release capture on x86-64 Linux or WSL.' >&2
  exit 1
fi

# Use the headless shell revision from the npm lockfile, even on hosts with Chrome.
unset FEEDBACK_CHROMIUM
node node_modules/playwright-core/cli.js install --only-shell chromium

tmp=$(mktemp -d /tmp/feedback-fonts.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
package=fonts-noto-cjk_20220127+repack1-1_all.deb
digest=e804b3474a79bd70d5f03f590e2d06dbc5ce17f48be7cfaf6c48086471edd5be
if [[ -n ${FEEDBACK_FONT_DEB:-} ]]; then
  cp -- "$FEEDBACK_FONT_DEB" "$tmp/fonts.deb"
else
  curl -fsSL --retry 3 "https://archive.ubuntu.com/ubuntu/pool/main/f/fonts-noto-cjk/$package" -o "$tmp/fonts.deb"
fi
echo "$digest  $tmp/fonts.deb" | sha256sum --check -
dpkg-deb -x "$tmp/fonts.deb" "$tmp"

# Keep system and user fallback fonts out of Chromium's glyph selection.
export FONTCONFIG_FILE="$tmp/fonts.conf"
cat > "$FONTCONFIG_FILE" <<EOF
<fontconfig>
  <dir>$tmp/usr/share/fonts/opentype/noto</dir>
  <cachedir>$tmp/cache</cachedir>
  <alias binding="strong"><family>serif</family><prefer><family>Noto Serif CJK SC</family></prefer></alias>
  <alias binding="strong"><family>monospace</family><prefer><family>Noto Sans Mono CJK SC</family></prefer></alias>
  <!-- The collection's first face is Japanese. Provide a Chinese fallback for system-ui and missing families. -->
  <match target="pattern">
    <edit name="family" mode="append_last" binding="strong"><string>Noto Sans CJK SC</string></edit>
  </match>
</fontconfig>
EOF
if [[ $(fc-match -f '%{family}' 'system-ui:lang=zh-cn') != 'Noto Sans CJK SC' ]]; then
  echo 'Expected Noto Sans CJK SC for reader screenshots.' >&2
  exit 1
fi
npm run prepare:feedback
