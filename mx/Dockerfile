FROM rust:1.99-alpine@sha256:44819b27be4c97b0e4d7203bd2e02c4820f97700211b6a37fb4c246a2de59383 AS build
RUN apk add --no-cache musl-dev
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
ARG SEMANTIC=0
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target \
    set -eu; \
    case "$SEMANTIC" in 0) set -- ;; 1) set -- --features semantic ;; *) exit 2 ;; esac; \
    cargo build --locked --release --bin mx "$@"; \
    mkdir -p /rootfs/data/.missions /rootfs/tmp; \
    chmod 700 /rootfs/data/.missions; \
    chmod 1777 /rootfs/tmp; \
    chown 65532:65532 /rootfs/data/.missions; \
    cp target/release/mx /rootfs/mx

FROM scratch
COPY --from=build /rootfs/ /
USER 65532:65532
ENV HOME=/data USER=mx
RUN ["/mx", "version"]
ENTRYPOINT ["/mx"]
CMD ["--help"]
