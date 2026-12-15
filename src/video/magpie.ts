import { magpieGateway } from "../channels/magpie.ts"
import type { ChannelDeps } from "../channels/types.ts"
import { ImageGenError } from "../util/errors.ts"
import { readLimitedBytes, withTimeout } from "../util/limits.ts"
import { saveVideo } from "./file.ts"

const supported = new Set([
  "xai/grok-imagine-video",
  "xai/grok-imagine-video-1.5",
  "xai/grok-imagine-video-1.5-lite",
])
export function isSupportedVideoId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith("magpie/") && supported.has(id.slice("magpie/".length))
}

export const VIDEO_SIZES = ["1280x720", "720x1280"]
const CONNECTION_HINT = "Connect Magpie Images to Pi and reload Pi to use video generation."

export interface VideoModel {
  id: string
  firstFrame: boolean
}

export interface VideoCatalog {
  models: VideoModel[]
  unsupported: string[]
  error?: string
}

export function describeVideoModel(model: VideoModel) {
  return `${model.id} — duration in seconds, size ${VIDEO_SIZES.join(" or ")}${model.firstFrame ? ", firstFrame (PNG/JPEG)" : ""}`
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function catalog(body: unknown): VideoCatalog {
  if (!record(body) || !Array.isArray(body.data)) throw new ImageGenError("Invalid Magpie video model list.")
  const models = new Map<string, VideoModel>()
  const unsupported = new Set<string>()
  for (const row of body.data) {
    if (!record(row) || row.kind !== "video" || typeof row.id !== "string" || !/^[\w.:-]+(?:\/[\w.:-]+)+$/.test(row.id)) continue
    const id = `magpie/${row.id}`
    const inputs = record(row.modalities) ? row.modalities.input : undefined
    const endpoints = row.supported_endpoint_types
    if (!supported.has(row.id) || (Array.isArray(endpoints) && !endpoints.includes("openai-video")) ||
        (Array.isArray(inputs) && !inputs.includes("text"))) {
      unsupported.add(id)
      continue
    }
    models.set(id, { id, firstFrame: Array.isArray(inputs) && inputs.includes("image") })
  }
  return { models: [...models.values()], unsupported: [...unsupported] }
}

export interface VideoJob {
  id: string
  status: "queued" | "in_progress" | "completed" | "failed"
  progress?: number
  model?: string
}

export function validJobId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value)
}

export class UnknownVideoStatus extends ImageGenError {
  constructor(readonly jobId: string) {
    super("Magpie returned an unknown video status. Check this job before submitting again.")
  }
}

function parseJob(body: unknown, expectedId?: string): VideoJob {
  if (!record(body) || !validJobId(body.id) || (expectedId && body.id !== expectedId)) {
    throw new ImageGenError("Magpie returned an invalid or mismatched video job ID.")
  }
  const { id, status, progress, model } = body
  if (status !== "queued" && status !== "in_progress" && status !== "completed" && status !== "failed") {
    throw new UnknownVideoStatus(id)
  }
  return {
    id, status,
    ...(typeof progress === "number" && progress >= 0 && progress <= 100 ? { progress } : {}),
    ...(typeof model === "string" && supported.has(model) ? { model: `magpie/${model}` } : {}),
  }
}

export class VideoHttpError extends ImageGenError {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(status === 401 || status === 403 ? "Magpie denied video access. Check the account and model permissions."
      : status === 404 ? "Magpie could not find the video endpoint, model or job."
      : status === 429 ? "Magpie rate limited the video request."
      : `Magpie video request failed (HTTP ${status}).`)
  }
}

async function readJson(response: Response): Promise<unknown> {
  const bytes = await readLimitedBytes(response, 1024 * 1024)
  return JSON.parse(new TextDecoder().decode(bytes))
}

/** 一次调用固定使用同一网关和认证，任务 ID 不跨网关传递。 */
export class VideoGateway {
  private constructor(private deps: ChannelDeps, private base: string, private headers: Headers) {}

  static async connect(deps: ChannelDeps, signal: AbortSignal) {
    // Pi 的 getProviderAuth 没有 signal 参数，取消时无需等待它完成。
    signal.throwIfAborted()
    const gateway = await Promise.race([
      magpieGateway(deps, signal),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ])
    if (!gateway) throw new ImageGenError(CONNECTION_HINT)
    return new VideoGateway(deps, gateway.base, gateway.headers)
  }

  private async request<T>(
    path: string,
    signal: AbortSignal,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
    body?: object,
  ): Promise<T> {
    const timeout = withTimeout(this.deps.timeoutMs, signal)
    let response: Response | undefined
    try {
      timeout.signal.throwIfAborted()
      const headers = new Headers(this.headers)
      if (body) headers.set("Content-Type", "application/json")
      response = await this.deps.fetch(`${this.base}/${path}`, {
        method: body ? "POST" : "GET", headers, redirect: "error", signal: timeout.signal,
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!response.ok) throw new VideoHttpError(response.status, response.headers.get("retry-after"))
      return await consume(response, timeout.signal)
    } catch (error) {
      void response?.body?.cancel().catch(() => {})
      if (signal.aborted) throw error
      if (timeout.timedOut()) throw new ImageGenError("The Magpie video request timed out.")
      if (error instanceof ImageGenError) throw error
      throw new ImageGenError("Could not read a valid response from the Magpie video gateway.")
    } finally {
      timeout.dispose()
    }
  }

  async models(signal: AbortSignal) {
    return catalog(await this.request("models?kind=video", signal, readJson))
  }

  async submit(input: { model: string; prompt: string; duration?: number; size?: string; frame?: string }, signal: AbortSignal) {
    const body = await this.request("videos", signal, readJson, {
      model: input.model.slice("magpie/".length), prompt: input.prompt, seconds: input.duration, size: input.size,
      input_reference: input.frame ? { image_url: input.frame } : undefined,
    })
    return parseJob(body)
  }

  async poll(id: string, signal: AbortSignal) {
    return parseJob(await this.request(`videos/${encodeURIComponent(id)}`, signal, readJson), id)
  }

  download(id: string, path: string, signal: AbortSignal) {
    return this.request(`videos/${encodeURIComponent(id)}/content`, signal, (response, downloadSignal) =>
      saveVideo(response, path, downloadSignal))
  }
}

/** 视频目录查询失败不影响图片工具。 */
export async function discoverVideos(deps: ChannelDeps, signal?: AbortSignal): Promise<VideoCatalog> {
  const timeout = withTimeout(3000, signal)
  try {
    const gateway = await VideoGateway.connect(deps, timeout.signal)
    return await gateway.models(timeout.signal)
  } catch (error) {
    return { models: [], unsupported: [], error: error instanceof ImageGenError ? error.message : "Could not discover Magpie video models." }
  } finally {
    timeout.dispose()
  }
}
