/** Observe the video's document, which may be a popup owned by another page.
 * Pausing a remote publication keeps its subscription and receiver available.
 * A hidden opener must never pause video in a visible meeting window.
 */
export function observeRTCVideoVisibility(
  video: HTMLVideoElement,
  changed: (visible: boolean) => void,
) {
  const doc = video.ownerDocument;
  let previous: boolean | undefined;
  const update = () => {
    const visible =
      doc.visibilityState !== "hidden" ||
      doc.pictureInPictureElement === video ||
      (video as HTMLVideoElement & { webkitPresentationMode?: string })
        .webkitPresentationMode === "picture-in-picture";
    if (visible === previous) return;
    previous = visible;
    changed(visible);
  };
  doc.addEventListener("visibilitychange", update);
  video.addEventListener("enterpictureinpicture", update);
  video.addEventListener("leavepictureinpicture", update);
  video.addEventListener("webkitpresentationmodechanged", update);
  update();
  return () => {
    doc.removeEventListener("visibilitychange", update);
    video.removeEventListener("enterpictureinpicture", update);
    video.removeEventListener("leavepictureinpicture", update);
    video.removeEventListener("webkitpresentationmodechanged", update);
  };
}
