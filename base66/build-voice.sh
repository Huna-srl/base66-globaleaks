#!/bin/sh
# Base66 A3+, 2026-12-20. Build only in a clean, disposable checkout.
set -eu
cd "$(dirname "$0")/.."
command -v brotli >/dev/null
node base66/tests/voice_a3plus_test.mjs --long --24k
node base66/tests/voice_recorder_test.mjs
(
  cd client
  export CYPRESS_INSTALL_BINARY=0 NG_CLI_ANALYTICS=false
  npm ci
  ./node_modules/grunt/bin/grunt build
)
node base66/tests/voice_bundle_test.mjs
(cd client/build && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > client/voice.sha256
(cd client/build && sha256sum --quiet -c ../voice.sha256)
