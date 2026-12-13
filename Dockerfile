# Build a trimmed static FFmpeg for posters and compatible playback. Pin all three
# source archives and ship them with the build script for GPL redistribution.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS ffmpeg
ARG FFMPEG_VERSION=9.0.2
ARG FFMPEG_SHA256=8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
ARG X264_VERSION=0.165.3223+git20250910.0480cb0
ARG X264_SHA256=de68ca43d0c6e09baeb86a38ed5cde86b0a84a21d6babcc569804201dc9df133
ARG DAV1D_VERSION=1.5.4
ARG DAV1D_SHA256=686616b7c69eb88d44459391ab25cac13b6647a3b288835c5784e71c1514a5c5
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential ca-certificates curl meson nasm ninja-build pkg-config xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSLo dav1d.tar.xz "https://downloads.videolan.org/pub/videolan/dav1d/${DAV1D_VERSION}/dav1d-${DAV1D_VERSION}.tar.xz" \
    && echo "${DAV1D_SHA256}  dav1d.tar.xz" | sha256sum -c - \
    && curl -fsSLo x264.tar.xz "https://deb.debian.org/debian/pool/main/x/x264/x264_${X264_VERSION}.orig.tar.xz" \
    && echo "${X264_SHA256}  x264.tar.xz" | sha256sum -c - \
    && curl -fsSLo ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
    && echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c -
COPY scripts/build-ffmpeg.sh .
RUN sh build-ffmpeg.sh

# Search by meaning: sqlite-vec built from pinned source (with an AVX2 and FMA build beside the
# portable one on x86-64, loaded only on CPUs that have them) and the all-MiniLM-L6-v2 embedding
# model, each checked by the SHA-256 in the script. Nothing is downloaded at run time.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS semantic
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential ca-certificates curl libsqlite3-dev \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/semantic-assets.sh /src/semantic-assets.sh
RUN sh /src/semantic-assets.sh /opt/nimbus-semantic

FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile
RUN bun run build
# The server runs from source with Bun; it needs only production dependencies and the built client.
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules .turbo apps/*/.turbo packages/*/.turbo \
    && bun install --frozen-lockfile --production
# ONNX Runtime ships binaries for every platform (~250 MB); keep only this image's.
RUN arch=$(case "$(uname -m)" in x86_64) echo x64 ;; aarch64) echo arm64 ;; esac) \
    && for napi in node_modules/.bun/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v*; do \
         find "$napi" -mindepth 1 -maxdepth 1 ! -name linux -exec rm -rf {} + \
         && find "$napi/linux" -mindepth 1 -maxdepth 1 ! -name "$arch" -exec rm -rf {} + \
         && test -f "$napi/linux/$arch/onnxruntime_binding.node"; \
       done
# Which build this is, so it can take part in in-app updates (docs/updates.md). CI passes these;
# an image built without them has no build metadata and looks for no update.
ARG NIMBUS_REPOSITORY=""
ARG NIMBUS_COMMIT=""
ARG NIMBUS_SEQUENCE=""
ARG NIMBUS_CHANNEL=""
ARG NIMBUS_IMAGE=""
RUN if [ -n "$NIMBUS_SEQUENCE" ]; then \
      printf '{"repository":"%s","commit":"%s","sequence":%s,"channel":"%s","image":"%s"}\n' \
        "$NIMBUS_REPOSITORY" "$NIMBUS_COMMIT" "$NIMBUS_SEQUENCE" "$NIMBUS_CHANNEL" "$NIMBUS_IMAGE" \
        > apps/web/build-info.json; \
    fi

FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d
# pdftoppm renders PDF thumbnails, and bsdtar (libarchive, ~3 MB) lists archives for their
# previews; Debian ships their security updates.
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils libarchive-tools \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ffmpeg /src/ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /src/LICENSE.md /src/COPYING.GPLv2 /src/COPYING.LGPLv2.1 /usr/local/share/licenses/ffmpeg/
COPY --from=ffmpeg /src/x264/COPYING /usr/local/share/licenses/x264/
COPY --from=ffmpeg /src/*.tar.xz /src/build-ffmpeg.sh /usr/local/share/src/ffmpeg/
COPY --from=ffmpeg /src/dav1d/COPYING /usr/local/share/licenses/dav1d/
COPY --from=semantic /opt/nimbus-semantic/sqlite-vec /usr/local/lib/nimbus-semantic/sqlite-vec
COPY --from=semantic /opt/nimbus-semantic/model /usr/local/lib/nimbus-semantic/model
COPY --from=semantic /opt/nimbus-semantic/licenses /usr/local/share/licenses/nimbus-semantic/
WORKDIR /app
ENV NODE_ENV=production NIMBUS_DATA_ROOT=/data NIMBUS_CONFIG_ROOT=/config PORT=3000 \
    NIMBUS_SEMANTIC_DIR=/usr/local/lib/nimbus-semantic
# Application files stay owned by root and read-only to the PUID:PGID the server runs as.
COPY --from=build /app /app
COPY --chmod=755 scripts/docker-entrypoint.sh /usr/local/bin/nimbus-entrypoint
RUN mkdir /data /config && chown 1000:1000 /data /config
# In-app updates (docs/updates.md): a user of their own for the installer, with no login and no
# process but an install's, and the store installed releases live in. The store and its releases
# are root's; only staging, where the installer unpacks, is the update user's, and closed to the
# servers' user. Mount a volume at /var/lib/nimbus to keep installed releases across recreation.
RUN groupadd --system --gid 1100 nimbus-update \
    && useradd --system --uid 1100 --gid 1100 --no-create-home --home-dir /nonexistent \
       --shell /usr/sbin/nologin nimbus-update \
    && install -d -o root -g root -m 755 /var/lib/nimbus /var/lib/nimbus/releases \
    && install -d -o 1100 -g root -m 750 /var/lib/nimbus/staging
WORKDIR /app/apps/web
EXPOSE 3000
VOLUME ["/data", "/config"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD bun -e 'fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/health`).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
ENTRYPOINT ["nimbus-entrypoint"]
# The supervisor runs the server and can replace it with a fresh one without closing the port:
# `docker exec <container> bun server/supervisor/control.ts restart`. See the README's
# "Restarts without downtime".
CMD ["bun", "server/supervisor/main.ts"]
