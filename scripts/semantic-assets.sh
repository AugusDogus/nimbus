#!/bin/sh
# Builds sqlite-vec and fetches the embedding model that search by meaning uses (README, "Search
# inside files"), each pinned by version and checksum, into the folder given:
#
#   sh scripts/semantic-assets.sh "${XDG_CACHE_HOME:-$HOME/.cache}/nimbus/semantic"
#
# The Docker image runs it in a build stage. Development servers and tests look in that cache
# folder (or in NIMBUS_SEMANTIC_DIR); without it, search inside files matches words only.
# Needs curl, sha256sum, a C compiler and SQLite's headers (libsqlite3-dev).
#
# Layout of the folder:
#   sqlite-vec/portable/vec0.so    any CPU of this architecture
#   sqlite-vec/x86-64-v3/vec0.so   x86-64 with AVX2 and FMA (2.5x faster scans), x86-64 only
#   model/model.onnx, model/vocab.txt, model/model.json
set -eu

SQLITE_VEC_VERSION=0.1.9
SQLITE_VEC_SHA256=3acd67cb4aff080c7050926fd3cf8227905fe5b7ee3829d8ee5024ab1283cf61
MODEL_REPO=Xenova/all-MiniLM-L6-v2
MODEL_REVISION=751bff37182d3f1213fa05d7196b954e230abad9
MODEL_FILE=onnx/model_uint8.onnx
MODEL_SHA256=57097fb267dcffb2a9f12fba945201c76ae99b7640ed1c6389cc9e0341c71ee6
VOCAB_SHA256=07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3

out=${1:?Pass the folder to build into, such as ~/.cache/nimbus/semantic.}
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fetch() { # url sha256 file
  curl -fsSLo "$3" "$1"
  echo "$2  $3" | sha256sum -c --quiet -
}

fetch "https://github.com/asg017/sqlite-vec/releases/download/v${SQLITE_VEC_VERSION}/sqlite-vec-${SQLITE_VEC_VERSION}-amalgamation.tar.gz" \
  "$SQLITE_VEC_SHA256" "$work/sqlite-vec.tar.gz"
tar -xzf "$work/sqlite-vec.tar.gz" -C "$work"
build() { # variant flags...
  variant=$1
  shift
  mkdir -p "$out/sqlite-vec/$variant"
  # The flags of upstream's Makefile for a loadable extension.
  ${CC:-cc} -fPIC -shared -O3 -w "$@" "$work/sqlite-vec.c" -o "$out/sqlite-vec/$variant/vec0.so" -lm
}
build portable
if [ "$(uname -m)" = x86_64 ]; then
  build x86-64-v3 -DSQLITE_VEC_ENABLE_AVX -mavx2 -mfma
fi

model="https://huggingface.co/${MODEL_REPO}/resolve/${MODEL_REVISION}"
mkdir -p "$out/model"
fetch "$model/$MODEL_FILE" "$MODEL_SHA256" "$work/model.onnx"
fetch "$model/vocab.txt" "$VOCAB_SHA256" "$work/vocab.txt"
mv "$work/model.onnx" "$work/vocab.txt" "$out/model/"
# Which model the vectors come from: stored with them, so another model re-embeds every file.
printf '{"id":"%s@%s/%s","sha256":"%s"}\n' "$MODEL_REPO" "$MODEL_REVISION" "$MODEL_FILE" "$MODEL_SHA256" \
  > "$out/model/model.json"
echo "Built sqlite-vec ${SQLITE_VEC_VERSION} and fetched ${MODEL_REPO}@${MODEL_REVISION} into $out."
