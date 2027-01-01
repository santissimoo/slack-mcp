#!/bin/sh
set -eu
export BLOOD_TOOLCHAIN=local
bin="$HOME/.blood/toolchains/v0.0.30"
export PATH="$bin:$PATH"
"$bin/blood" --frozen check
"$bin/blood" --frozen lint
bun check --no-script --strict --noEmit --skipLibCheck --module preserve --target esnext \
  --lib esnext,dom,dom.iterable executor-app/index.ts intake/index.ts standalone/index.ts
