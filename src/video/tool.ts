import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { loadConfig } from "../config.ts"
import type { ImageGenToolOptions } from "../tool.ts"
import { ImageGenError } from "../util/errors.ts"
import { describeVideoModel, UnknownVideoStatus, validJobId, VIDEO_SIZES, type VideoModel } from "./magpie.ts"
import { runVideo, type VideoRequest } from "./runner.ts"

const output = Type.Object({
  status: Type.String({ enum: ["completed", "pending"] }),
  jobId: Type.String(),
  provider: Type.String(),
  model: Type.Optional(Type.String()),
  paths: Type.Array(Type.String()),
  bytes: Type.Optional(Type.Integer()),
})

export function registerVideoGenTool(pi: ExtensionAPI, createDeps: ImageGenToolOptions["createDeps"], models: VideoModel[]) {
  const description = models.length
    ? `Generate one MP4 with a model and prompt. Only use options listed for that model.\n${models.map((m) => `- ${describeVideoModel(m)}`).join("\n")}`
    : "No video models available for new jobs. Run /media-gen to refresh."
  const parameters = Type.Object({
    model: Type.Optional(Type.String({ enum: models.map((m) => m.id), description: "Full model ID for a new video." })),
    prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 12000, description: "Describe the scene and motion for a new video." })),
    duration: Type.Optional(Type.Integer({ minimum: 1, description: "Duration in seconds, subject to the model's limits." })),
    size: Type.Optional(Type.String({ enum: VIDEO_SIZES })),
    firstFrame: Type.Optional(Type.String({ minLength: 1, description: "Local PNG or JPEG to animate, up to 20 MiB." })),
    outputPath: Type.Optional(Type.String({ minLength: 1, description: "A directory or new .mp4 path. Existing files are never replaced." })),
    jobId: Type.Optional(Type.String({ minLength: 1, description: "Resume an existing job. Only outputPath may accompany jobId." })),
  }, { additionalProperties: false })
  pi.registerTool({
    name: "video_gen",
    label: "Generate Video",
    description: `${description}\nWait up to 10 minutes. Resume pending jobs with jobId and optional outputPath only. Never resubmit to check progress.`,
    promptSnippet: models.length ? "Generate a video with Magpie or resume a video job." : "Resume an existing Magpie video job.",
    parameters: models.length ? parameters : Type.Object({
      jobId: Type.String({ minLength: 1 }), outputPath: parameters.properties.outputPath,
    }, { additionalProperties: false }),
    outputSchema: output,
    executionMode: "sequential",
    annotations: { openWorldHint: true, readOnlyHint: false, idempotentHint: false },
    async execute(_toolCallId, params: VideoRequest, signal, onUpdate, ctx) {
      let jobId = validJobId(params.jobId) ? params.jobId : undefined
      try {
        if (Object.keys(params).some((key) => !Object.hasOwn(parameters.properties, key))) {
          throw new ImageGenError("Unsupported video parameter. Check the video_gen options.")
        }
        if (params.jobId === undefined && !models.some((m) => m.id === params.model)) {
          throw new ImageGenError("Specify an available video model. Run /media-gen to refresh the list.")
        }
        const config = await loadConfig()
        const result = await runVideo({
          request: params, cwd: ctx.cwd, config, deps: createDeps(ctx, config), signal,
          onProgress(job) {
            jobId = job.id
            const progress = job.progress === undefined ? "" : ` (${job.progress}%)`
            const state = job.status === "completed" ? "downloading" : job.status
            onUpdate?.({ content: [{ type: "text", text: `Video ${job.id} — ${state}${progress}` }], details: { jobId, status: state } })
          },
        })
        const text = result.status === "completed"
          ? `Saved video ${result.jobId} to ${result.paths[0]} (${result.bytes} bytes).`
          : `Video pending. Resume with video_gen(${JSON.stringify({ jobId: result.jobId, outputPath: params.outputPath })}).`
        return { content: [{ type: "text", text }], details: result, structuredContent: result }
      } catch (error) {
        if (error instanceof UnknownVideoStatus) jobId = error.jobId
        const message = error instanceof ImageGenError ? error.message : "The video request failed. Check Magpie before submitting again."
        return {
          content: [{ type: "text", text: jobId ? `${message} Job ID: ${jobId}` : message }],
          details: { error: message, ...(jobId ? { jobId } : {}) }, isError: true,
        }
      }
    },
  })
}
