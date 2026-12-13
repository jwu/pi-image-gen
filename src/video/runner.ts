import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { ChannelDeps } from "../channels/types.ts"
import type { ImageGenConfig } from "../config.ts"
import { withSlot } from "../util/concurrency.ts"
import { ImageGenError } from "../util/errors.ts"
import { readReferenceImage, toDataUrl } from "../util/image.ts"
import { withTimeout } from "../util/limits.ts"
import { prepareVideoPath } from "./file.ts"
import { VIDEO_SIZES, UnknownVideoStatus, VideoGateway, VideoHttpError, validJobId, type VideoJob } from "./magpie.ts"

const MAX_WAIT_MS = 10 * 60_000
const POLL_MS = 3000

export interface VideoRequest {
  model?: string
  prompt?: string
  duration?: number
  size?: string
  firstFrame?: string
  outputPath?: string
  jobId?: string
}

interface VideoOptions {
  request: VideoRequest
  cwd: string
  config: ImageGenConfig
  deps: ChannelDeps
  signal?: AbortSignal
  onProgress?: (job: VideoJob) => void
}

function validate(request: VideoRequest) {
  const { jobId, model, prompt, duration, size, firstFrame, outputPath } = request
  if (outputPath !== undefined && !outputPath.trim()) throw new ImageGenError("Provide a non-empty outputPath.")
  if (jobId !== undefined) {
    if (!validJobId(jobId)) throw new ImageGenError("Invalid video jobId.")
    if (Object.keys(request).some((key) => key !== "jobId" && key !== "outputPath")) {
      throw new ImageGenError("Only outputPath may accompany jobId. Resuming never creates a new video.")
    }
    return
  }
  if (!model || !prompt?.trim() || prompt.length > 12_000) throw new ImageGenError("Provide a video model and a non-empty prompt of up to 12000 characters.")
  if (duration !== undefined && (!Number.isSafeInteger(duration) || duration < 1 || duration > 2147483647)) {
    throw new ImageGenError("Video duration must be a positive integer in seconds within the gateway range.")
  }
  if (size !== undefined && !VIDEO_SIZES.includes(size)) throw new ImageGenError(`Choose a video size of ${VIDEO_SIZES.join(" or ")}.`)
  if (firstFrame !== undefined && !firstFrame.trim()) throw new ImageGenError("Provide a local firstFrame path.")
}

async function start(gateway: VideoGateway, request: VideoRequest, cwd: string, signal: AbortSignal) {
  const { models } = await gateway.models(signal)
  const model = models.find((item) => item.id === request.model)
  if (!model) throw new ImageGenError("Video model unavailable. Run /media-gen to refresh Magpie models.")
  let frame: string | undefined
  if (request.firstFrame) {
    if (!model.firstFrame) throw new ImageGenError("This video model does not accept a first frame.")
    const path = resolve(cwd, request.firstFrame)
    const maxBytes = 20 * 1024 * 1024
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile() || info.size > maxBytes) throw new ImageGenError("Use a local first frame up to 20 MiB.")
    const image = await readReferenceImage(path, maxBytes).catch(() => undefined)
    if (!image || image.mimeType === "image/webp") throw new ImageGenError("Use a readable PNG or JPEG first frame up to 20 MiB.")
    frame = toDataUrl(image.mimeType, image.bytes)
  }
  signal.throwIfAborted()
  try {
    return await gateway.submit({ model: model.id, prompt: request.prompt!.trim(), duration: request.duration, size: request.size, frame }, signal)
  } catch (error) {
    if (error instanceof UnknownVideoStatus || (error instanceof VideoHttpError && error.status < 500)) throw error
    throw new ImageGenError("Video submission could not be confirmed. It may have been billed. Check Magpie before submitting again.")
  }
}

function retryDelay(header: string | null, now: number, fallback: number): number {
  if (!header) return fallback
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  return Number.isFinite(ms) ? Math.max(POLL_MS, ms) : fallback
}

export function runVideo(options: VideoOptions) {
  return withSlot(options.config.maxConcurrent, () => runJob(options))
}

async function runJob({ request, cwd, deps, config, signal, onProgress }: VideoOptions) {
  validate(request)
  const deadline = deps.now() + MAX_WAIT_MS
  const timeout = withTimeout(MAX_WAIT_MS, signal)
  const active = timeout.signal
  let id = request.jobId
  let model = request.model
  let job: VideoJob | undefined
  const result = () => ({ jobId: id!, provider: "magpie" as const, ...(model ? { model } : {}) })
  const pending = () => ({ ...result(), status: "pending" as const, paths: [] as string[] })
  try {
    active.throwIfAborted()
    const path = await prepareVideoPath(cwd, config.outputDir, request.outputPath)
    const gateway = await VideoGateway.connect(deps, active)
    let delay = 0
    let backoff = POLL_MS
    let rechecking = false
    for (;;) {
      const remaining = deadline - deps.now()
      if (id && remaining <= 0) return pending()
      if (delay) await deps.sleep(Math.min(delay, remaining), active)
      active.throwIfAborted()
      if (id && deps.now() >= deadline) return pending()
      let next: VideoJob
      try {
        next = id ? await gateway.poll(id, active) : await start(gateway, request, cwd, active)
      } catch (error) {
        if (!id || !(error instanceof VideoHttpError) || error.status !== 429) throw error
        delay = retryDelay(error.retryAfter, deps.now(), backoff)
        backoff = Math.min(backoff * 2, 30_000)
        continue
      }
      id = next.id
      model ??= next.model
      if (job?.status !== next.status || job.progress !== next.progress) onProgress?.(next)
      job = next
      backoff = POLL_MS
      delay = POLL_MS
      if (job.status === "failed") throw new ImageGenError("The video job failed, expired or was cancelled in Magpie.")
      if (job.status !== "completed") {
        rechecking = false
        continue
      }
      if (rechecking) throw new ImageGenError("Magpie reports completion but the video could not be downloaded. Resume with jobId.")
      try {
        const bytes = await gateway.download(id, path, active)
        return { ...result(), status: "completed" as const, paths: [path], bytes }
      } catch (error) {
        if (!(error instanceof VideoHttpError) || error.status !== 409) throw error
        rechecking = true
        delay = 0
      }
    }
  } catch (error) {
    if (signal?.aborted) throw new ImageGenError("Stopped waiting locally. Any submitted video may still run and incur charges.")
    if (timeout.timedOut() && id && job?.status !== "completed") return pending()
    if (timeout.timedOut() && id) throw new ImageGenError("Video download timed out. Resume with jobId.")
    throw error
  } finally {
    timeout.dispose()
  }
}
