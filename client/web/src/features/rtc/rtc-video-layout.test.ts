import { expect, it } from "vitest";
import { applyRTCSubscriptions, rtcMainVideo } from "@chaitin/magicmeet/rtc-subscriptions";

function participant(identity: string, camera = true, share = false) {
  const publication = (source: string, isMuted: boolean) => ({
    source,
    isMuted,
    isDesired: false,
    quality: 0,
    setSubscribed(value: boolean) {
      this.isDesired = value;
    },
    setVideoQuality(value: 0 | 2) {
      this.quality = value;
    },
  });
  return {
    identity,
    videoTrackPublications: new Map([
      ["camera", publication("camera", !camera)],
      ["screen", publication("screen_share", !share)],
    ]),
    audioTrackPublications: new Map(),
  };
}

it("releases a page before requesting replacements, keeping the requested video graph at nine", () => {
  const peers = Array.from({ length: 20 }, (_, i) => participant(String(i)));
  applyRTCSubscriptions(
    peers,
    peers.slice(10, 19).map((p) => p.identity),
    9,
    new Set(),
    "10",
  );
  let maximum = 9;
  const order: string[] = [];
  for (const p of peers) {
    const pub = p.videoTrackPublications.get("camera")!;
    pub.setSubscribed = function (value: boolean) {
      this.isDesired = value;
      order.push(value ? "add" : "remove");
      maximum = Math.max(
        maximum,
        peers.filter((q) => q.videoTrackPublications.get("camera")!.isDesired)
          .length,
      );
    };
  }
  applyRTCSubscriptions(
    peers,
    peers.slice(0, 9).map((p) => p.identity),
    9,
    new Set(),
    "0",
  );
  expect(maximum).toBe(9);
  expect(order.slice(0, 9)).toEqual(Array(9).fill("remove"));
});


it("an off-camera remote cannot confine an available camera to thumbnail quality", () => {
  const peers = [participant("me"), participant("off", false), participant("camera")];
  const main = rtcMainVideo(peers, "me");
  expect(main).toBe("camera");
  applyRTCSubscriptions(peers.slice(1), peers.map(p => p.identity), 9, new Set(), main);
  expect(peers[2].videoTrackPublications.get("camera")).toMatchObject({ isDesired: true, quality: 2 });
  expect(peers[1].videoTrackPublications.get("camera")!.isDesired).toBe(false);
});

it("selects from unmuted publication metadata and updates when a camera stops", () => {
  const peers = [participant("me"), participant("first"), participant("next")];
  expect(rtcMainVideo(peers, "me")).toBe("first");
  peers[1].videoTrackPublications.get("camera")!.isMuted = true;
  expect(rtcMainVideo(peers, "me")).toBe("next");
  peers[2].videoTrackPublications.get("camera")!.isMuted = true;
  expect(rtcMainVideo(peers, "me")).toBe("me");
  peers[0].videoTrackPublications.get("camera")!.isMuted = true;
  expect(rtcMainVideo(peers, "me")).toBe("first");
  expect(rtcMainVideo([], "me")).toBeUndefined();
});

it("prioritizes an available screen share over cameras while staying on the visible page", () => {
  const peers = [participant("me", true, true), participant("camera"), participant("share", false, true)];
  expect(rtcMainVideo(peers, "me")).toBe("share");
  peers[2].videoTrackPublications.get("screen")!.isMuted = true;
  expect(rtcMainVideo(peers, "me")).toBe("me");
  expect(rtcMainVideo(peers.slice(1), "me")).toBe("camera");
  expect(rtcMainVideo([peers[2]], "me")).toBe("share");
});
