# syntax=docker/dockerfile:1
#
# The Lanterna Rubra server: one executable on a small base image, run as a non-root user.
#
#   docker build -t lanterna-rubra .
#   docker buildx build --platform linux/amd64,linux/arm64 -t lanterna-rubra .
#
# The executable is cross-compiled on the build machine's own architecture, so only the small
# final stage runs under emulation in a multi-platform build.

FROM --platform=$BUILDPLATFORM oven/bun:1.4.5 AS build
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

FROM debian:bookworm-slim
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
