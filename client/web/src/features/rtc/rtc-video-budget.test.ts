import { expect, it } from "vitest"
import { RemoteTrackPublication, Track, TrackEvent } from "livekit-client"
import { rtcCameraPublishOptions } from "@chaitin/magicmeet/rtc-subscriptions"

it("the installed SDK preserves the grid quality cap with adaptive stream on a large display", () => {
  const pub = new RemoteTrackPublication(
    Track.Kind.Video,
    {
      sid: "TR_camera",
      name: "camera",
      source: 1,
      type: 1,
      muted: false,
      width: 1280,
      height: 720,
      simulcast: true,
      layers: [
        { quality: 0, width: 320, height: 180 },
        { quality: 2, width: 1280, height: 720 },
      ],
    } as never,
    true
  )
  const messages: { quality?: number; width?: number; height?: number }[] = []
  pub.on(TrackEvent.UpdateSettings, (settings) => messages.push(settings))
  pub.setVideoQuality(0)
  // Exercise the real SDK adaptive-stream event boundary, not our mock.
  ;(
    pub as unknown as {
      handleVideoDimensionsChange(d: { width: number; height: number }): void
    }
  ).handleVideoDimensionsChange({ width: 2560, height: 1440 })
  expect(messages.at(-1)?.quality).toBe(0)
  pub.setVideoQuality(2)
  expect(messages.at(-1)?.quality).toBe(2)
})

it("camera publication separates 15 fps main and 5 fps thumbnail layers", () => {
  for (const quality of ["360p", "720p"] as const) {
    const options = rtcCameraPublishOptions(quality)
    expect(options.simulcast).toBe(true)
    expect(options.videoSimulcastLayers).toEqual([
      expect.objectContaining({
        width: 320,
        height: 180,
        encoding: { maxBitrate: 60000, maxFramerate: 5 },
      }),
    ])
    expect(options.videoEncoding.maxFramerate).toBe(15)
  }
})

it("VP9 uses independent 180p and HD layers and keeps an H264 fallback", () => {
  const options = rtcCameraPublishOptions("720p", true)
  expect(options.videoCodec).toBe("vp9")
  expect(options.scalabilityMode).toBe("L1T1")
  expect(options.backupCodec).toEqual({ codec: "h264", encoding: { maxBitrate: 1200000, maxFramerate: 15 } })
  expect(options.videoEncoding).toEqual({
    maxBitrate: 750000,
    maxFramerate: 15,
  })
  expect(options.videoSimulcastLayers[0].encoding.maxBitrate).toBe(60000)
  expect(options.videoSimulcastLayers[0].resolution).toEqual({
    width: 320,
    height: 180,
    frameRate: 5,
  })
})
