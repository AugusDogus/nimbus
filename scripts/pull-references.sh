#!/bin/sh
set -eu
mkdir -p .reference
reference() {
  dir=.reference/$1
  if [ ! -e "$dir" ]; then
    git clone --depth 1 --branch "$3" "https://github.com/$2.git" "$dir"
  fi
  if [ "$(git -C "$dir" rev-parse HEAD)" != "$4" ]; then
    echo "Expected $dir at $4. Move the existing checkout aside before retrying." >&2
    exit 1
  fi
  echo "$dir at $3"
}
reference effect Effect-TS/effect effect@4.2.1 97bb35b0d030a3423dd7ddb3517adfe7a1e4592b
reference alchemy alchemy-run/alchemy v2.0.0-beta.88 2de9f7785a9089e270d93730e3172e7e50094e6c
