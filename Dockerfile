# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# The Lanterna Rubra server: one executable on a small base image, run as a non-root user.
#
#   docker build -t lanterna-rubra .
#   docker buildx build --platform linux/amd64,linux/arm64 -t lanterna-rubra .
#
# The executable is cross-compiled on the build machine's own architecture, so only the small
# final stage runs under emulation in a multi-platform build.

# Every image is named by its digest as well as its tag: the tag says which version was meant,
# the digest is what is built from. To move one, take the new digest from
#   docker buildx imagetools inspect <image>:<tag> --format '{{.Manifest.Digest}}'
FROM --platform=$BUILDPLATFORM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) target=bun-linux-x64 ;; \
      arm64) target=bun-linux-arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && bun run build:server --target "$target" \
 && mv dist/lanterna-rubra-linux-* /lanterna-rubra

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
# bubblewrap confines recipe code at the "sandbox" isolation level; ca-certificates is for TLS
# to the provider and to the package registry.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --user-group --create-home --home-dir /var/lib/lanterna-rubra lanterna
COPY --from=build /lanterna-rubra /usr/local/bin/lanterna-rubra
USER 10001:10001
WORKDIR /var/lib/lanterna-rubra
ENV LR_WORK_DIR=/var/lib/lanterna-rubra/work
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s --retries=3 CMD ["lanterna-rubra", "healthcheck"]
ENTRYPOINT ["lanterna-rubra"]
CMD ["all"]
