/**
 * pi-media-gen：让 coding agent 通过 `image_gen` 和 `video_gen` 生成图片和视频。
 *
 * 工厂里迁移旧版文件并注册工具和命令，不启动任何进程、socket 或定时器 —— 长生命周期资源在真正需要时再创建。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { CodexAuth } from "./auth/codex.ts"
import { GrokAuth } from "./auth/grok.ts"
import { ImageGenAuthStore } from "./auth/store.ts"
import { catalogKey, readCatalog, writeCatalog } from "./catalog-cache.ts"
import { codexChannel } from "./channels/codex.ts"
import { grokChannel } from "./channels/grok.ts"
import { discoverNativeRoutes, routeWarnings, type NativeRoutes } from "./channels/native-routes.ts"
import { getMagpieModels, magpieChannel } from "./channels/magpie.ts"
import { openaiChannel } from "./channels/openai.ts"
import type { Channel, ChannelDeps } from "./channels/types.ts"
import { registerImageGenCommand } from "./commands.ts"
import { defaultConfig, loadConfig, type ImageGenConfig } from "./config.ts"
import { migrateLegacyFiles } from "./paths.ts"
import { availableModels } from "./models.ts"
import { registerImageGenTool } from "./tool.ts"
import { discoverVideos } from "./video/magpie.ts"
import { registerVideoGenTool } from "./video/tool.ts"

/** 设备码轮询之类的等待用；`signal` 触发时立即拒绝。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    // 非交互会话等待视频轮询时，计时器可能是唯一的活动句柄。
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export default async function mediaGenExtension(pi: ExtensionAPI): Promise<void> {
  await migrateLegacyFiles()
  const store = new ImageGenAuthStore()
  const grokAuth = new GrokAuth({
    store,
    fetch: globalThis.fetch,
    now: () => Date.now(),
    sleep,
  })
  const codexAuth = new CodexAuth({
    store,
    fetch: globalThis.fetch,
    now: () => Date.now(),
  })
  const channels: readonly Channel[] = [magpieChannel, codexChannel, grokChannel, openaiChannel]

  let routes: NativeRoutes = {}
  const createDeps = (ctx: ExtensionContext, config: ImageGenConfig): ChannelDeps => ({
    modelRegistry: ctx.modelRegistry,
    magpieOpenAiNative: config.magpieOpenAiNative ?? routes.openai?.native ?? false,
    nativeRoutes: routes,
    fetch: globalThis.fetch,
    store,
    grokAuth,
    codexAuth,
    env: process.env,
    timeoutMs: config.timeoutMs,
    now: () => Date.now(),
    sleep,
  })

  let background: Promise<void> | undefined
  let active: AbortController | undefined
  const options = { channels, store, createDeps, waitForDiscovery: async () => { await background } }
  registerImageGenTool(pi, options)
  // session_start 时其它扩展已经完成了 provider 注册。
  let videoRegistered = false
  const refreshModels = async (ctx: ExtensionContext, localOnly = false) => {
    // A command, reload or shutdown supersedes any pending startup discovery.
    active?.abort()
    active = new AbortController()
    const { signal } = active
    const config = await loadConfig().catch(() => defaultConfig())
    const deps = createDeps(ctx, config)
    const models = await getMagpieModels(deps, signal).catch(() => [])
    if (signal.aborted) return
    const key = catalogKey(deps, models, config.magpieOpenAiNative).catch(() => undefined)
    const cached = localOnly ? await readCatalog(await key) : undefined
    const [nextRoutes, videos] = localOnly
      ? [cached?.routes ?? {}, cached?.videos ?? { models: [], unsupported: [] }] as const
      : await Promise.all([
        discoverNativeRoutes(deps, models, config.magpieOpenAiNative, signal),
        discoverVideos(deps, signal),
      ])
    if (signal.aborted) return
    const warnings = routeWarnings(nextRoutes)
    const previous = routeWarnings(routes)
    const images = await availableModels(channels, {
      ...deps, nativeRoutes: nextRoutes,
      magpieOpenAiNative: config.magpieOpenAiNative ?? nextRoutes.openai?.native ?? false,
    }, config, signal, models)
    if (signal.aborted) return
    routes = nextRoutes
    registerImageGenTool(pi, options, images, warnings, config)
    for (const warning of warnings) {
      if (!previous.includes(warning)) ctx.ui.notify(warning, "warning")
    }
    if (videos.models.length || videoRegistered) {
      registerVideoGenTool(pi, createDeps, videos.models, config)
      videoRegistered = true
    }
    if (!localOnly) {
      const fingerprint = await key
      if (fingerprint && !signal.aborted) await writeCatalog(fingerprint, nextRoutes, videos, signal)
    }
    if (!signal.aborted) return { images, videos, warnings }
  }
  const refreshCatalog = registerImageGenCommand(pi, { ...options, grokAuth, codexAuth, refreshModels })
  pi.on("session_start", async (_event, ctx) => {
    if (!refreshCatalog) return
    const initial = await refreshCatalog(ctx, true)
    if (!initial || /^(1|true|yes)$/i.test(process.env.PI_OFFLINE?.trim() ?? "")) return
    const pending = refreshCatalog(ctx)
    const controller = active
    background = pending.then(() => {}, () => {
      if (!controller?.signal.aborted) ctx.ui.notify("Media catalog refresh failed. Run /media-gen to retry.", "warning")
    })
  })
  pi.on("session_shutdown", () => { active?.abort() })
}

export { ImageGenAuthStore } from "./auth/store.ts"
export { CodexAuth } from "./auth/codex.ts"
export { GrokAuth } from "./auth/grok.ts"
export { codexChannel } from "./channels/codex.ts"
export { grokChannel } from "./channels/grok.ts"
export { magpieChannel } from "./channels/magpie.ts"
export { openaiChannel } from "./channels/openai.ts"
export { registerImageGenCommand } from "./commands.ts"
export { registerImageGenTool } from "./tool.ts"
export { runGeneration } from "./runner.ts"
