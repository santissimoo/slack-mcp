#!/bin/sh
set -eu
export BLOOD_TOOLCHAIN=local
bin="$HOME/.blood/toolchains/v0.0.30"
export PATH="$bin:$PATH"
mkdir -p build
BLOOD_CPU=-mno-simd128 "$bin/blood" --frozen build --opt z --target wasm32 --emit cdylib -o build/slack.wasm
wasm-opt build/slack.wasm --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int \
  -Oz --llvm-memory-copy-fill-lowering --llvm-nontrapping-fptoint-lowering --signext-lowering -o build/lowered.wasm
wasm2js build/lowered.wasm -Oz -o build/raw.js
bun generate.js
bun build build/isolated.js --minify --target=browser --outfile=build/blood.generated.js
if [ "$(wc -c < build/blood.generated.js)" -gt 2000000 ]; then
  echo "Compiled Slack module exceeds Executor's 2 MB source file limit" >&2
  exit 1
fi
mv build/blood.generated.js executor-app/blood.generated.js
