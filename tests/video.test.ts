import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { defaultConfig, type ImageGenConfig } from "../src/config.ts"
import { discoverVideos, type VideoJob } from "../src/video/magpie.ts"
import { runVideo, type VideoRequest } from "../src/video/runner.ts"
import { registerVideoGenTool } from "../src/video/tool.ts"
import { jsonBody, makeDeps, PNG_BYTES, pngBase64, stubFetch } from "./helpers.ts"

const base = "https://gateway.example.test/v1"
const id = "xai/grok-imagine-video"
const model = `magpie/${id}`
const jobId = "video_xai.req-1.123.abc"
const request = { model, prompt: " a kite " }
const row = { id, kind: "video", modalities: { input: ["text", "image"] }, supported_endpoint_types: ["openai-video"] }
const list = (...rows: unknown[]) => Response.json({ data: rows })
const job = (status: string, progress?: number) => Response.json({ id: jobId, status, progress, model: id })
const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex")
const video = () => new Response(mp4, { headers: { "Content-Type": "video/mp4" } })
const failure = (status: number, headers?: Record<string, string>) => new Response("secret", { status, headers })
let cwd: string
let configPath: string | undefined
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "media-video-"))
  configPath = process.env.PI_MEDIA_GEN_CONFIG_FILE
  process.env.PI_MEDIA_GEN_CONFIG_FILE = join(cwd, "config.json")
})
afterEach(async () => {
  if (configPath === undefined) delete process.env.PI_MEDIA_GEN_CONFIG_FILE
  else process.env.PI_MEDIA_GEN_CONFIG_FILE = configPath
  await rm(cwd, { recursive: true, force: true })
})

function setup(...responses: Response[]) {
  let now = 0
  const waits: number[] = []
  const updates: VideoJob[] = []
  const http = stubFetch(() => {
    const response = responses.shift()
    if (!response) throw new Error("Unexpected network request")
    return response
  })
  const deps = makeDeps({
    fetch: http.fetch,
    now: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms },
    modelRegistry: {
      getProviderAuth: async (provider) => provider === "magpie-images" ? {
        auth: { apiKey: "secret", baseUrl: base + "/", headers: { "X-Test": "header" } },
      } : undefined,
      getAvailableOfType: async () => [],
      generateImages: async () => { throw new Error("Unexpected image call") },
    },
  })
  const run = (params: VideoRequest = request, signal?: AbortSignal) => runVideo({
    cwd, deps, config: defaultConfig(), request: params, signal, onProgress: (job) => updates.push(job),
  })
  const notifications: string[] = []
  const tool = (available = true, preferences: Partial<ImageGenConfig> = {}, confirm?: () => Promise<boolean>) => {
    let definition: ToolDefinition | undefined
    const pi = { registerTool(value: ToolDefinition) { definition = value } } as unknown as ExtensionAPI
    registerVideoGenTool(pi, () => deps, available ? [{ id: model, firstFrame: true }] : [], preferences)
    const ctx = { cwd, hasUI: !!confirm, ui: { confirm, notify: (message: string) => notifications.push(message) } }
    const execute = (params: VideoRequest) => definition!.execute("test", params, undefined, undefined, ctx as never)
    return Object.assign(execute, { definition: definition! })
  }
  return { run, deps, waits, updates, calls: http.calls, tool, notifications }
}

test("video discovery filters unrelated endpoints and preserves precise IDs and input capabilities", async () => {
  const { deps, calls } = setup(list(row, row, { ...row, kind: "image" }, { ...row, id: id + "-1.5" },
    { ...row, id: id + "-1.5-lite", modalities: { input: ["text"] } }, { ...row, id: "other/unmapped" }))
  expect(await discoverVideos(deps)).toEqual({
    models: [{ id: model, firstFrame: true }, { id: model + "-1.5", firstFrame: true }, { id: model + "-1.5-lite", firstFrame: false }],
    unsupported: ["magpie/other/unmapped"],
  })
  expect(calls.map((c) => c.url)).toEqual([`${base}/models?kind=video`])
  expect((await discoverVideos(setup(list()).deps)).models).toHaveLength(0)
  expect((await discoverVideos(makeDeps())).error).toContain("Connect Magpie")
  for (const response of [failure(403), new Response("secret"), Response.json({})]) {
    const result = await discoverVideos(setup(response).deps)
    expect(result.error).toBeDefined()
    expect(JSON.stringify(result)).not.toContain("secret")
    expect(result.models).toHaveLength(0)
  }
})

test("new job maps firstFrame and seconds, updates only on changes, uses only authenticated Magpie URLs", async () => {
  await writeFile(join(cwd, "frame.png"), PNG_BYTES)
  const { calls, updates, run } = setup(list(row), job("queued"), job("queued"), job("in_progress", 42), job("completed"), video())
  const result = await run({ ...request, size: "1280x720", duration: 6, firstFrame: "frame.png", outputPath: "result.mp4" })
  expect(result).toEqual({ status: "completed", jobId, model, provider: "magpie", paths: [join(cwd, "result.mp4")], bytes: mp4.length })
  expect(await readFile(result.paths[0]!)).toEqual(mp4)
  expect(updates.map((j) => j.status)).toEqual(["queued", "in_progress", "completed"])
  expect(updates[1]?.progress).toBe(42)
  expect(calls.map((c) => c.init?.method)).toEqual(["GET", "POST", "GET", "GET", "GET", "GET"])
  expect(calls.map((c) => c.url.slice(base.length))).toEqual(["/models?kind=video", "/videos", ...Array(3).fill(`/videos/${jobId}`), `/videos/${jobId}/content`])
  expect(jsonBody(calls[1]?.init)).toEqual({ model: id, prompt: "a kite", seconds: 6, size: "1280x720", input_reference: { image_url: `data:image/png;base64,${pngBase64()}` } })
  for (const { init } of calls) {
    expect(init?.redirect).toBe("error")
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer secret")
    expect(new Headers(init?.headers).get("X-Test")).toBe("header")
  }
})

test("resume bypasses discovery and POST, obeys Retry-After and bounded backoff, rechecks a 409", async () => {
  const { run, waits, calls } = setup(failure(429, { "Retry-After": "8" }), failure(429), failure(429), job("completed"),
    failure(409), job("in_progress"), job("completed"), video())
  expect((await run({ jobId })).status).toBe("completed")
  expect(waits).toEqual([8000, 6000, 12000, 3000])
  expect(calls.every((c) => c.url.startsWith(`${base}/videos/${jobId}`) && c.init?.method === "GET")).toBe(true)
})

test("pending returns the job ID within the time budget and resume-only registration can finish it", async () => {
  const { tool, calls, waits } = setup(list(row), job("queued"), failure(429, { "Retry-After": "1000" }), job("completed"), video())
  const pending = await tool()(request)
  expect(pending.structuredContent).toEqual({ status: "pending", jobId, model, provider: "magpie", paths: [] })
  expect(waits).toEqual([3000, 597000])
  const resume = tool(false)
  expect((await resume(request)).isError).toBe(true)
  const completed = await resume({ jobId })
  expect(completed.structuredContent).toMatchObject({ status: "completed", jobId, bytes: mp4.length })
  expect(completed.content.map((c) => c.type)).toEqual(["text"])
  expect(calls.filter((c) => c.init?.method === "POST")).toHaveLength(1)
})

const short = "grok-imagine-video"
const paidFallback = { defaultModels: { video_gen: short }, defaultProviders: { "grok-*": ["grok", "magpie/xai"] } }

test("video schema advertises short names and uses only the video default for new jobs", async () => {
  const { tool, calls } = setup(list(row), job("completed"), video())
  const preferences = { defaultModels: { image_gen: "gpt-image-2", video_gen: short } }
  const execute = tool(true, preferences)
  expect(execute.definition.description).toContain(`Default video model: ${short}`)
  expect(execute.definition.parameters).toMatchObject({ properties: { model: { enum: [model, short] } } })
  await writeFile(join(cwd, "config.json"), JSON.stringify({ defaultModels: { image_gen: "gpt-image-2" } }))
  expect((await execute({ prompt: request.prompt })).isError).toBe(true)
  expect(calls).toHaveLength(0)
  await writeFile(join(cwd, "config.json"), JSON.stringify(preferences))
  expect((await execute({ prompt: request.prompt })).structuredContent).toMatchObject({ model })
  expect(jsonBody(calls[1]?.init)).toMatchObject({ model: id })
})

test("short video names respect provider restrictions, full IDs override them and resume ignores defaults", async () => {
  const { tool, calls } = setup(list(row), job("completed"), video(), job("completed"), video())
  const preferences = { defaultModels: { video_gen: short }, defaultProviders: { "grok-*": ["grok"] } }
  await writeFile(join(cwd, "config.json"), JSON.stringify(preferences))
  const execute = tool(true, preferences)
  expect((await execute({ ...request, model: short })).isError).toBe(true)
  expect(calls).toHaveLength(0)
  expect((await execute(request)).structuredContent).toMatchObject({ model })
  expect((await execute({ jobId, outputPath: "resume.mp4" })).structuredContent).toMatchObject({ jobId })
  expect(calls.map(c => c.init?.method)).toEqual(["GET", "POST", "GET", "GET", "GET"])
})

test("paid video fallback requires interactive confirmation before any submission", async () => {
  await writeFile(join(cwd, "config.json"), JSON.stringify(paidFallback))
  const { tool, calls } = setup(list(row), job("completed"), video())
  let confirmations = 0
  for (const confirm of [undefined, async () => { confirmations++; return false }]) {
    const result = await tool(true, paidFallback, confirm)({ prompt: request.prompt })
    expect(result.isError).toBe(true)
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("not confirmed") })
    expect(calls).toHaveLength(0)
  }
  expect(confirmations).toBe(1)
  const result = await tool(true, paidFallback, async () => true)({ prompt: request.prompt })
  expect(result.structuredContent).toMatchObject({ model, warnings: [expect.stringContaining(model)] })
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Warning:") })
  expect(calls.filter(c => c.init?.method === "POST")).toHaveLength(1)
})

test("ordinary video fallback shows the warning even on failure and never retries the POST", async () => {
  const preferences = { defaultProviders: { "grok-*": ["openai", "magpie/xai"] } }
  await writeFile(join(cwd, "config.json"), JSON.stringify(preferences))
  const { tool, calls, notifications } = setup(list(row), failure(500))
  const result = await tool(true, preferences, async () => false)({ ...request, model: short })
  expect(notifications).toEqual([expect.stringContaining(model)])
  expect(result.isError).toBe(true)
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("openai") })
  expect(calls.map(c => c.init?.method)).toEqual(["GET", "POST"])
})

test("invalid local requests and paths never submit a billed job", async () => {
  const { tool, calls } = setup()
  const execute = tool()
  await writeFile(join(cwd, "exists.mp4"), "existing")
  for (const params of [
    {}, { ...request, prompt: " " }, { ...request, model: id }, { ...request, duration: 0 }, { ...request, duration: 2.5 },
    { ...request, size: "1920x1080" }, { ...request, outputPath: "exists.mp4" }, { ...request, jobId }, { ...request, n: 2 },
    ...["", ".", "..", "a/../b", "a\\b", "x?query", "%2f", "id\n"].map((jobId) => ({ jobId })),
  ]) expect((await execute(params)).isError).toBe(true)
  expect(calls).toHaveLength(0)
  expect(await readFile(join(cwd, "exists.mp4"), "utf8")).toBe("existing")
})

test("checks live availability and first-frame type before submission", async () => {
  await writeFile(join(cwd, "frame"), "not an image")
  for (const catalog of [list(), list({ ...row, modalities: { input: ["text"] } }), list(row), failure(403)]) {
    const { tool, calls } = setup(catalog)
    const result = await tool()({ ...request, firstFrame: "frame" })
    expect(result.isError).toBe(true)
    expect(calls.map((c) => c.init?.method)).toEqual(["GET"])
  }
})

test("HTTP and ambiguous submit failures never retry or leak response text", async () => {
  for (const response of [failure(429), failure(500), new Response("secret"), Response.json({ status: "queued" })]) {
    const { tool, calls } = setup(list(row), response)
    const result = await tool()(request)
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain("secret")
    expect(calls).toHaveLength(2)
    expect(jsonBody(calls[1]?.init)).toEqual({ model: id, prompt: "a kite" })
  }
})

test("failed, mismatched and unknown states, inaccessible jobs and download failures retain the original ID", async () => {
  for (const responses of [
    [job("failed")], [job("secret")], [Response.json({ id: "secret", status: "completed" })], [failure(404)],
    [job("completed"), failure(409), job("completed")], [job("completed"), failure(409), job("failed")],
    [job("completed"), new Response("secret")],
  ]) {
    const { tool, calls } = setup(list(row), job("queued"), ...responses)
    const result = await tool()(request)
    expect(result.isError).toBe(true)
    expect(result.details).toMatchObject({ jobId })
    expect(JSON.stringify(result)).not.toContain("secret")
    expect(calls).toHaveLength(2 + responses.length)
  }
  expect(await readdir(join(cwd, "generated"))).toEqual([])
})

test("an unexpected status in a successful POST still exposes the job ID for recovery", async () => {
  const { tool, calls } = setup(list(row), job("unexpected"))
  const result = await tool()(request)
  expect(result.isError).toBe(true)
  expect(result.details).toMatchObject({ jobId })
  expect(calls).toHaveLength(2)
})

test("an unconfirmed POST times out without retrying or suggesting a new charge", async () => {
  const { deps, run } = setup()
  deps.timeoutMs = 20
  const { fetch, calls } = stubFetch((_url, init) => {
    if (init?.method === "GET") return list(row)
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("secret"))))
  })
  deps.fetch = fetch
  await expect(run()).rejects.toThrow("may have been billed")
  expect(calls).toHaveLength(2)
})

test("local cancellation ends the wait without a remote cancel or second submission", async () => {
  const { run, calls, deps, updates } = setup(list(row), job("queued"))
  const controller = new AbortController()
  deps.sleep = async () => { controller.abort(new Error("secret")) }
  await expect(run(request, controller.signal)).rejects.toThrow("may still run")
  expect(updates[0]?.id).toBe(jobId)
  expect(calls).toHaveLength(2)
})
