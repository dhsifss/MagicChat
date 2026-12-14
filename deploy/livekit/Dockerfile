# Build from the repository root. Audio discovery and metadata paging are part
# of the MagicChat SFU; compact metadata retains the full RTP history.
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
RUN apk add --no-cache git ca-certificates
WORKDIR /src
ADD https://codeload.github.com/livekit/livekit/tar.gz/385aa40f9292fe1db8caad87301e4b285b7c198a /tmp/livekit.tar.gz
RUN echo '3e55849d55ddb01df0407f0896d564d09e9b2b6697be1a827c9f4854e963dbff  /tmp/livekit.tar.gz' | sha256sum -c - && tar -xzf /tmp/livekit.tar.gz --strip-components=1
COPY deploy/livekit/patches/v1.13.11-paged-sender-metadata.patch /tmp/metadata.patch
COPY deploy/livekit/patches/v1.13.11-room-speaker-discovery.patch /tmp/speakers.patch
COPY deploy/livekit/patches/v1.13.11-compact-sequencer-metadata.patch /tmp/compact.patch
RUN git init -q && git apply --check /tmp/metadata.patch && git apply /tmp/metadata.patch && git apply --check /tmp/speakers.patch && git apply /tmp/speakers.patch && git apply --check /tmp/compact.patch && git apply /tmp/compact.patch
COPY deploy/livekit/patches/v1.13.11-speaker-subscription-feedback.patch /tmp/speaker-feedback.patch
RUN git apply --check /tmp/speaker-feedback.patch && git apply /tmp/speaker-feedback.patch
# Subscription churn can detach a sender retained by a negotiation snapshot.
# Handle that exact benign state without masking other sender binding errors.
COPY deploy/livekit/patches/webrtc-v4.2.18-warp.7-removed-sender.patch /tmp/removed-sender.patch
RUN go mod download github.com/livekit/webrtc-pion/v4@v4.2.18-warp.7 && cp -a "$(go env GOMODCACHE)/github.com/livekit/webrtc-pion/v4@v4.2.18-warp.7" /webrtc-pion && chmod -R u+w /webrtc-pion && git -C /webrtc-pion init -q && git -C /webrtc-pion apply --check /tmp/removed-sender.patch && git -C /webrtc-pion apply /tmp/removed-sender.patch && go mod edit -replace github.com/pion/webrtc/v4=/webrtc-pion
ARG TARGETOS=linux
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /livekit-server ./cmd/server
FROM livekit/livekit-server@sha256:25cd902de7cacbd5f1f779f6a6ac1eae20ba8f56b0935934ce6b0ab80d1e3d20
COPY --from=build --chmod=755 /livekit-server /livekit-server
LABEL org.opencontainers.image.revision="385aa40f9292fe1db8caad87301e4b285b7c198a"
LABEL magicchat.rtc.patch="814f33e3f5cbc39d200ccb94fec520c1c072a3775c8579ad1eac8951d3e24990" magicchat.rtc.speaker-discovery-patch="37d09013285ee345dd2bfbe102de37aa2a643d666b7b2af7d67b0d127b6a4ccf"
LABEL magicchat.rtc.compact-sequencer-patch="451091c068940af3ac70f21ca6489a0b4f3ad0da6f7dee7a505dbff1283135f2"

LABEL magicchat.rtc.removed-sender-patch="805f267b94f8817c79d081e868d98fcb675b7f8c51985d26dc0a871ce43e301a"

LABEL magicchat.rtc.speaker-feedback-patch="dd81281a8b64a1b373efe6e282582c0a0af92306397d0419569080965321d1ac"
