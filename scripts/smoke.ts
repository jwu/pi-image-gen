/**
 * 冒烟验证：用 pi **真实的扩展加载器**加载本插件，确认模块能被 jiti 解析、图片和视频工具按模型注册。
 *
 * 用临时目录与模拟模型验证发现、登录和退出，不发送网络请求。
 *
 * 说明：`loadExtensions` 没有从 pi 的包入口导出，这里按文件路径动态 import —— 属于开发期验证，
 * pi 升级时若内部布局变化，这个脚本可能需要跟着调。
 *
 * 用法：bun run scripts/smoke.ts
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const extensionPath = fileURLToPath(new URL("../src/extension.ts", import.meta.url))

const entry = import.meta.resolve("@earendil-works/pi-coding-agent")
const loaderPath = new URL("./core/extensions/loader.js", entry).href
const { loadExtensions } = (await import(loaderPath)) as {
  loadExtensions: (
    paths: string[],
    cwd: string,
    eventBus: unknown,
    runtime: unknown,
  ) => Promise<{
    extensions: Array<{
      path: string
      tools: Map<string, { definition: {
        description: string
        execute: (id: string, params: unknown, signal: undefined, update: undefined, ctx: unknown) => Promise<{
          structuredContent: { paths: string[]; sizes: string[]; warnings: string[] }
        }>
        parameters: { required?: string[]; properties: { model: { enum?: string[] } } }
      } }>
      handlers: Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>
      commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>
    }>
    errors: Array<{ path: string; error: string }>
    warnings: unknown[]
  }>
}

const temp = await mkdtemp(join(tmpdir(), "pi-media-gen-smoke-"))
process.env["PI_CODING_AGENT_DIR"] = temp
for (const prefix of ["PI_IMAGE_GEN", "PI_MEDIA_GEN"]) {
  delete process.env[`${prefix}_CONFIG_FILE`]
  delete process.env[`${prefix}_AUTH_FILE`]
}
await mkdir(join(temp, "image-gen"))
await writeFile(join(temp, "image-gen", "config.json"), JSON.stringify({ inlineImages: 2 }))
await writeFile(join(temp, "image-gen", "auth.json"), JSON.stringify({
  version: 1, providers: { openai: { type: "api_key", key: "mock-legacy-key" } },
}))
delete process.env["OPENAI_API_KEY"]
delete process.env["PI_OFFLINE"]

const result = await loadExtensions(
  [extensionPath],
  packageRoot,
  createEventBus(),
  createExtensionRuntime(),
)

if (result.errors.length > 0) {
  console.error("Extension failed to load:")
  for (const error of result.errors) console.error(`- ${error.path}: ${error.error}`)
  process.exit(1)
}

const toolNames = result.extensions.flatMap((extension) => [...extension.tools.keys()])
if (!toolNames.includes("image_gen")) {
  console.error(`image_gen was not registered; registered tools: ${toolNames.join(", ") || "(none)"}`)
  process.exit(1)
}

const commandNames = result.extensions.flatMap((extension) => [...extension.commands.keys()])
assert(commandNames.includes("image-gen"), "Missing /image-gen alias")
if (!commandNames.includes("media-gen")) {
  console.error(`/media-gen was not registered; registered commands: ${commandNames.join(", ") || "(none)"}`)
  process.exit(1)
}

// Tab 补全也是对外契约的一部分，值得写死在这里。
const imageGen = result.extensions
  .flatMap((extension) => [...extension.commands.entries()])
  .find(([name]) => name === "media-gen")?.[1] as
  | { getArgumentCompletions?: unknown }
  | undefined
if (typeof imageGen?.getArgumentCompletions !== "function") {
  console.error("/media-gen is missing getArgumentCompletions (Tab completion)")
  process.exit(1)
}

const originalFetch = globalThis.fetch
try {
  const extension = result.extensions[0]!
  const videoId = "xai/grok-imagine-video"
  let videos = false
  let status = ""
  let discoveryCalls = 0
  let nativeStatus = 403
  const notices: string[] = []
  globalThis.fetch = (async (url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer mock-token")
    if (String(url).endsWith("/native/openai/v1/models")) {
      assert.equal(init?.method, "GET")
      return Response.json(nativeStatus === 200 ? { data: [{ id: "gpt-image-2" }] } : { error: "sensitive" }, { status: nativeStatus })
    }
    if (String(url).endsWith("/models?kind=video")) {
      discoveryCalls++
      return Response.json({ data: videos ? [{ id: videoId, kind: "video", modalities: { input: ["text", "image"] } }] : [] })
    }
    if (String(url).endsWith("/videos")) {
      assert.deepEqual(JSON.parse(String(init?.body)), { model: videoId, prompt: "smoke" })
      return Response.json({ id: "video_smoke", status: "completed" })
    }
    if (String(url).endsWith("/videos/video_smoke/content")) {
      return new Response(Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex"), { headers: { "content-type": "video/mp4" } })
    }
    throw new Error("Unexpected smoke request")
  }) as typeof fetch
  const ctx = {
    ui: { notify: (message: string, kind: string) => {
      status = message
      if (kind === "warning") notices.push(message)
    } },
    modelRegistry: {
      getAvailableOfType: async () => [{ id: "codex/example", input: ["text"], baseUrl: "https://gateway.example.test/v1" }],
      getProviderAuth: async () => ({ auth: { apiKey: "mock-token" } }),
    },
  }
  const tool = () => extension.tools.get("image_gen")!.definition
  const models = () => tool().parameters.properties.model.enum?.filter(id => id.includes('/'))
  // A stalled gateway must not hold session_start. A manual refresh supersedes it.
  const fetchCatalog = globalThis.fetch
  let pendingSignal: AbortSignal | undefined
  const started = Promise.withResolvers<void>()
  globalThis.fetch = (async (_url, init) => {
    pendingSignal = init!.signal!
    started.resolve()
    return new Promise<Response>((_, reject) => {
      pendingSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  }) as typeof fetch
  const start = async () => {
    for (const handler of extension.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx)
    }
  }
  await start()
  await started.promise
  assert.equal(pendingSignal?.aborted, false)
  globalThis.fetch = fetchCatalog
  assert.deepEqual(models(), ["magpie/codex/example", "openai/gpt-image-2"])
  assert.equal(JSON.parse(await readFile(join(temp, "media-gen", "config.json"), "utf8")).inlineImages, 2)
  assert.match(tool().description, /magpie\/codex\/example .*text only/)
  const command = extension.commands.get("media-gen")!
  await extension.commands.get("image-gen")!.handler("logout openai", ctx)
  assert.equal(pendingSignal?.aborted, true)
  assert.deepEqual(models(), ["magpie/codex/example"])
  await command.handler("login openai sk-smoke-test", ctx)
  assert.deepEqual(models(), ["magpie/codex/example", "openai/gpt-image-2"])
  await extension.commands.get("image-gen")!.handler("default openai", ctx)
  assert.deepEqual(models(), ["openai/gpt-image-2", "magpie/codex/example"])
  await command.handler("logout openai", ctx)
  assert.deepEqual(models(), ["magpie/codex/example"])
  ctx.modelRegistry.getAvailableOfType = async () => [{
    id: "codex/gpt-image-2", input: ["text"], baseUrl: "https://gateway.example.test/v1",
  }]
  await command.handler("", ctx)
  assert.match(tool().description, /magpie\/codex\/gpt-image-2 .*resolution=auto\|1k\|2k\|4k/)
  assert(!extension.tools.has("video_gen"))
  videos = true
  const before = discoveryCalls
  await command.handler("status", ctx)
  assert.equal(discoveryCalls, before + 1)
  assert(status.includes("magpie/" + videoId))
  const cache = join(temp, "media-gen", "catalog.json")
  assert.doesNotMatch(await readFile(cache, "utf8"), /mock-token|gateway\.example/)
  process.env.PI_OFFLINE = "1"
  const calls = discoveryCalls
  const auth = ctx.modelRegistry.getProviderAuth
  ctx.modelRegistry.getProviderAuth = async () => ({ auth: { apiKey: "different-account" } })
  await start()
  assert(!("model" in extension.tools.get("video_gen")!.definition.parameters.properties))
  ctx.modelRegistry.getProviderAuth = auth
  await start()
  assert(extension.tools.get("video_gen")!.definition.parameters.properties.model.enum?.includes(videoId.split("/")[1]!))
  assert.equal(discoveryCalls, calls)
  await writeFile(cache, "invalid")
  await start()
  assert(!("model" in extension.tools.get("video_gen")!.definition.parameters.properties))
  await command.handler("status", ctx)
  assert.equal(discoveryCalls, calls + 1)
  delete process.env.PI_OFFLINE
  await command.handler("provider grok-* magpie/xai grok", ctx)
  await command.handler("model video_gen grok-imagine-video", ctx)
  const video = extension.tools.get("video_gen")!.definition
  assert.deepEqual(video.parameters.properties.model.enum, ["magpie/" + videoId, "grok-imagine-video"])
  await video.execute("smoke-video", {
    prompt: "smoke", outputPath: "clip.mp4",
  }, undefined, undefined, { ...ctx, cwd: temp })
  assert.equal((await readFile(join(temp, "clip.mp4"))).length, 24)
  videos = false
  await command.handler("", ctx)
  assert(!("model" in extension.tools.get("video_gen")!.definition.parameters.properties))
  {
    assert(tool().parameters.required?.includes("model"))
    ctx.modelRegistry.getAvailableOfType = async () => ["openai/gpt-image-2", "codex/gpt-image-2"].map(id => ({
      id, input: ["text"], baseUrl: "https://gateway.example.test/v1",
    }))
    nativeStatus = 200
    await command.handler("provider gpt-image-2 magpie/codex", ctx)
    await command.handler("model image_gen gpt-image-2", ctx)
    assert(!tool().parameters.required?.includes("model"))
    assert(tool().parameters.properties.model.enum?.includes("gpt-image-2"))
    assert.match(tool().description, /Default image model: magpie\/codex\/gpt-image-2/)
    const originalFetchForDiscovery = globalThis.fetch
    let body: unknown
    globalThis.fetch = (async (_url, init) => {
      body = JSON.parse(String(init?.body))
      return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] })
    }) as typeof fetch
    const result = await tool().execute("smoke", {
      prompt: "smoke", size: "16:9", resolution: "4K", returnImage: false,
    }, undefined, undefined, { ...ctx, cwd: temp })
    assert.deepEqual(body, { model: "codex/gpt-image-2", prompt: "smoke", n: 1, size: "3840x2160", response_format: "b64_json" })
    assert.deepEqual(result.structuredContent.sizes, ["1x1"])
    assert.match(result.structuredContent.warnings[0]!, /3840x2160.*1x1/)
    nativeStatus = 403
    const openai = "openai/gpt-image-2"
    ctx.modelRegistry.getAvailableOfType = async () => [{ id: openai, input: ["text", "image"], baseUrl: "https://gateway.example.test/v1" }]
    globalThis.fetch = originalFetchForDiscovery
    await command.handler("status", ctx)
    assert.match(tool().description, /magpie\/openai\/gpt-image-2 .*mask.*outputFormat/)
    assert.match(status, /magpie\/codex\/gpt-image-2 \(unavailable\)/)
    await command.handler("prefer clear gpt-image-2", ctx)
    assert.match(tool().description, /Default image model: magpie\/openai\/gpt-image-2/)
    await command.handler("model clear", ctx)
    assert(tool().parameters.required?.includes("model"))
    assert(!tool().description.includes("Default image model:"))
    await command.handler("status", ctx)
    assert(!tool().description.includes("partialImages"))
    assert.match(tool().description, /Warning: Magpie OpenAI native forwarding check failed .*403/)
    assert.match(status, /Standard Images selected/)
    assert(!status.includes("sensitive"))
    await command.handler("status", ctx)
    assert.equal(notices.filter(n => n.includes("native forwarding")).length, 1)
    globalThis.fetch = (async (url, init) => {
      assert.equal(String(url), "https://gateway.example.test/v1/images/edits")
      body = JSON.parse(String(init?.body))
      return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] })
    }) as typeof fetch
    await writeFile(join(temp, "mask.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64"))
    const edit = await tool().execute("smoke-edit", {
      model: `magpie/${openai}`, prompt: "edit", references: [result.structuredContent.paths[0]], mask: "mask.png",
      quality: "high", outputFormat: "webp", outputCompression: 70, returnImage: false,
    }, undefined, undefined, { ...ctx, cwd: temp })
    assert.equal((body as { output_format: string }).output_format, "png")
    assert.match(edit.structuredContent.paths[0]!, /\.webp$/)
    assert(edit.structuredContent.warnings.some(w => w.includes("HTTP 403")))
    globalThis.fetch = originalFetchForDiscovery
    nativeStatus = 200
    await command.handler("status", ctx)
    assert.match(tool().description, /partialImages/)
    assert(!tool().description.includes("check failed"))
    assert(!status.includes("check failed"))
    assert.equal((await readFile(edit.structuredContent.paths[0]!)).toString("ascii", 8, 12), "WEBP")
  }
  // A fresh background result updates both tools and the next offline startup.
  videos = true
  const expired = { ...JSON.parse(await readFile(cache, "utf8")), savedAt: 0 }
  await writeFile(cache, JSON.stringify(expired))
  await start()
  assert(!tool().description.includes("partialImages"))
  for (let attempt = 0; attempt < 100; attempt++) {
    if (JSON.parse(await readFile(cache, "utf8")).savedAt > 0) break
    await Bun.sleep(10)
  }
  assert.match(tool().description, /partialImages/)
  assert(extension.tools.get("video_gen")!.definition.parameters.properties.model.enum?.includes(`magpie/${videoId}`))
  process.env.PI_OFFLINE = "yes"
  await start()
  assert.match(tool().description, /partialImages/)
  assert(extension.tools.get("video_gen")!.definition.parameters.properties.model.enum?.includes(`magpie/${videoId}`))
  console.log("✓ Pi loading, migration, aliases, completion, background discovery, offline cache and mocked image/video generation passed.")
} finally {
  globalThis.fetch = originalFetch
  await rm(temp, { recursive: true, force: true })
}
