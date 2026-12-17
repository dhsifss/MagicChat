import { meetingMediaExecutor } from './meeting-media.js'
import { integrationError } from './integration-network.js'
import type { Host, Channel } from '../typescript/common/channel.js'
import type { Frame, IntegrationOperation } from './common/protocol.js'
export type IntegrationTransport = (
  request: IntegrationOperation,
  signal: AbortSignal,
) => Promise<unknown>
export type IntegrationWorker = {
  postMessage(frame: unknown): void
  terminate(): unknown
}

/** Frame delivery and I/O only. Business state belongs to the Core. */
export function integrationWorkerHost(
  open: (receive: (frame: Frame) => void, fail: () => void) => IntegrationWorker,
  request: IntegrationTransport,
): Host {
  return (_target, receive) =>
    new Promise<Channel>((resolve, reject) => {
      const abort = new AbortController()
      const media = meetingMediaExecutor((frame) => {
        if (!abort.signal.aborted) worker?.postMessage(frame)
      })
      let ready = false
      let worker: IntegrationWorker | undefined
      const fail = () => {
        if (abort.signal.aborted) return
        clearTimeout(startup)
        void media.close()
        abort.abort()
        receive({ t: 'fatal', error: 'worker_failure' })
        reject(new Error('worker_failure'))
        void worker?.terminate()
      }
      const startup = setTimeout(fail, 20000)
      try {
        worker = open((frame) => {
          if (abort.signal.aborted) return
          if (frame.t === 'fatal') {
            fail()
            return
          }
          if (frame.t === 'ready') {
            ready = true
            clearTimeout(startup)
            resolve({
              bindMeetingMedia: media.bind,
              post: (input) => {
                if (!abort.signal.aborted) worker!.postMessage(input)
              },
              close: async () => {
                clearTimeout(startup)
                await media.close()
                abort.abort()
                await worker!.terminate()
              },
            })
          } else if (
            frame.t === 'io' &&
            (frame.op === 'integration' || frame.op === 'meeting_media') &&
            ready
          ) {
            void Promise.resolve()
              .then(() =>
                frame.op === 'meeting_media'
                  ? media.execute(frame.args as Parameters<typeof media.execute>[0])
                  : request(frame.args as IntegrationOperation, abort.signal),
              )
              .then(
                (value) => {
                  if (!abort.signal.aborted) worker!.postMessage({ t: 'done', id: frame.id, value })
                },
                (error: unknown) => {
                  if (!abort.signal.aborted)
                    worker!.postMessage({
                      t: 'done',
                      id: frame.id,
                      error: integrationError(error),
                    })
                },
              )
          } else receive(frame)
        }, fail)
      } catch {
        fail()
      }
    })
}
