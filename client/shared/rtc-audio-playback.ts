type AudioTrack = {
  sid?: string;
  attach(): HTMLMediaElement;
  detach(): HTMLMediaElement[];
};

/** Own playback independently of SDK event pairing: repeated subscribe events
 * and replacement tracks must never leave orphan elements playing. */
export class RTCAudioPlayback {
  private entries = new Map<string | AudioTrack, {
    track: AudioTrack;
    element: HTMLMediaElement;
  }>();

  private root: HTMLElement;
  private blocked: () => void;
  constructor(root: HTMLElement, blocked: () => void) {
    this.root = root;
    this.blocked = blocked;
  }

  attach(track: AudioTrack) {
    const key = track.sid || track;
    const previous = this.entries.get(key);
    if (previous?.track === track) return;
    if (previous) this.detach(previous.track);
    const element = track.attach();
    this.entries.set(key, { track, element });
    element.autoplay = true;
    this.root.append(element);
    void element.play().catch(() => {
      if (this.entries.get(key)?.element === element) this.blocked();
    });
  }

  detach(track: AudioTrack) {
    const key = track.sid || track;
    const entry = this.entries.get(key);
    // A late unsubscribe for the previous track must not detach its replacement.
    if (entry?.track !== track) return;
    this.entries.delete(key);
    const elements = new Set([entry.element, ...track.detach()]);
    for (const element of elements) {
      element.pause();
      element.srcObject = null;
      element.remove();
    }
  }

  clear() {
    for (const { track } of [...this.entries.values()]) this.detach(track);
  }
}
