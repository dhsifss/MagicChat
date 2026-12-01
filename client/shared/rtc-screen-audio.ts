type LocalParticipant = {
  stopAudio(): void
  removeAudio(): Promise<void>
  screen(enabled: boolean, audio: boolean): Promise<unknown>
}

/** Serialize the capture chooser with policy changes. Recheck on completion so
 * an audio revocation during the chooser cannot leave a new audio track live. */
export class RTCScreenAudio {
  private allowed = false
  private queue: Promise<unknown> = Promise.resolve()
  private run(operation: () => Promise<void>) {
    const result = this.queue.catch(() => undefined).then(operation)
    this.queue = result
    return result
  }
  setAllowed(local: LocalParticipant, allowed: boolean) {
    this.allowed = allowed
    if (!allowed) local.stopAudio()
    return this.run(async () => {
      if (!this.allowed) await this.remove(local)
    })
  }
  screen(local: LocalParticipant, enabled: boolean, audio: boolean) {
    return this.run(async () => {
      await local.screen(enabled, enabled && audio && this.allowed)
      if (!this.allowed) await this.remove(local)
    })
  }
  private async remove(local: LocalParticipant) {
    local.stopAudio()
    await local.removeAudio()
  }
}
