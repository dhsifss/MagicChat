import { expect, it, vi } from "vitest";
import { observeRTCVideoVisibility } from "../../../../shared/rtc-video-visibility";
import { RemoteTrackPublication, Track, TrackEvent } from "livekit-client";

it("uses the video owner's visibility and retains its subscription across pause/resume", () => {
  const popup = document.implementation.createHTMLDocument("meeting");
  const video = popup.createElement("video");
  const mainHidden = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  let visibility = "visible",
    pip: Element | null = null;
  Object.defineProperty(popup, "visibilityState", { get: () => visibility });
  Object.defineProperty(popup, "pictureInPictureElement", { get: () => pip });
  const pub = new RemoteTrackPublication(
    Track.Kind.Video,
    {
      sid: "camera",
      name: "camera",
      type: 1,
      source: 1,
      width: 1280,
      height: 720,
    } as ConstructorParameters<typeof RemoteTrackPublication>[1],
    true,
  );
  const subscription = vi.fn(),
    settings: { disabled: boolean }[] = [];
  pub.on(TrackEvent.UpdateSubscription, subscription);
  pub.on(TrackEvent.UpdateSettings, (s) =>
    settings.push({ disabled: s.disabled }),
  );
  pub.setVideoQuality(0);
  const stop = observeRTCVideoVisibility(video, (visible) =>
    pub.setEnabled(visible),
  );
  try {
    expect(pub.isDesired).toBe(true);
    expect(pub.isEnabled).toBe(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pub.isEnabled).toBe(true);
    visibility = "hidden";
    popup.dispatchEvent(new Event("visibilitychange"));
    expect(pub.isEnabled).toBe(false);
    const before = settings.length;
    popup.dispatchEvent(new Event("visibilitychange"));
    expect(settings).toHaveLength(before);
    pip = video;
    video.dispatchEvent(new Event("enterpictureinpicture"));
    expect(pub.isEnabled).toBe(true);
    pip = null;
    video.dispatchEvent(new Event("leavepictureinpicture"));
    expect(pub.isEnabled).toBe(false);
    visibility = "visible";
    popup.dispatchEvent(new Event("visibilitychange"));
    expect(pub.isEnabled).toBe(true);
    expect(pub.videoQuality).toBe(0);
    expect(subscription).not.toHaveBeenCalled();
    stop();
    const after = settings.length;
    visibility = "hidden";
    popup.dispatchEvent(new Event("visibilitychange"));
    expect(settings).toHaveLength(after);
  } finally {
    stop();
    mainHidden.mockRestore();
  }
});

it("keeps a Safari picture-in-picture video enabled in its hidden document", () => {
  const doc = document.implementation.createHTMLDocument("meeting");
  Object.defineProperty(doc, "visibilityState", { value: "hidden" });
  const video = doc.createElement("video") as HTMLVideoElement & {
    webkitPresentationMode: string;
  };
  video.webkitPresentationMode = "picture-in-picture";
  const changed = vi.fn();
  const stop = observeRTCVideoVisibility(video, changed);
  expect(changed).toHaveBeenLastCalledWith(true);
  video.webkitPresentationMode = "inline";
  video.dispatchEvent(new Event("webkitpresentationmodechanged"));
  expect(changed).toHaveBeenLastCalledWith(false);
  stop();
});
