import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { magpieGateway } from "./channels/magpie.ts"
import type { NativeRoutes } from "./channels/native-routes.ts"
import type { ChannelDeps } from "./channels/types.ts"
import { resolveAgentDir } from "./paths.ts"
import { isSupportedVideoId, type VideoCatalog } from "./video/magpie.ts"

const maxAge = 24 * 60 * 60 * 1000
const cachePath = () => join(resolveAgentDir(), "media-gen", "catalog.json")

// Only the fingerprint goes to disk. Never persist gateway headers, URLs or error messages.
export async function catalogKey(deps: ChannelDeps, models: readonly { id: string; baseUrl: string }[], preference?: boolean) {
  // Pi may resolve credentials via an external command. A slow lookup is a cache miss.
  const signal = AbortSignal.timeout(50)
  const gateway = await Promise.race([
    magpieGateway(deps, signal, models[0]?.baseUrl),
    new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
  ])
  if (!gateway) return undefined
  return createHash("sha256").update(JSON.stringify([
    gateway.base, [...gateway.headers], models.map(m => [m.id, m.baseUrl]), preference,
  ])).digest("hex")
}

export async function readCatalog(key: string | undefined) {
  if (!key) return
  try {
    const data = JSON.parse(await readFile(cachePath(), "utf8"))
    const age = Date.now() - data.savedAt
    if (data.version !== 1 || data.key !== key || !(age >= 0 && age < maxAge)) return
    const routes: NativeRoutes = {}
    for (const provider of ["openai", "xai"] as const) {
      if (data[provider] === true) routes[provider] = { native: true }
    }
    const videos: VideoCatalog = { models: [], unsupported: [] }
    for (const model of data.videos) {
      if (isSupportedVideoId(model.id) && typeof model.firstFrame === "boolean") {
        videos.models.push({ id: model.id, firstFrame: model.firstFrame })
      }
    }
    return { routes, videos }
  } catch {
    return undefined
  }
}

export async function writeCatalog(key: string, routes: NativeRoutes, videos: VideoCatalog, signal: AbortSignal) {
  const path = cachePath()
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(temp, JSON.stringify({
      version: 1, key, savedAt: Date.now(), videos: videos.models,
      openai: routes.openai?.native, xai: routes.xai?.native,
    }), { mode: 0o600, flag: "wx", signal })
    signal.throwIfAborted()
    await rename(temp, path)
  } catch {
    // Read-only agent directories and concurrent shutdown must not break discovery.
    await rm(temp, { force: true }).catch(() => {})
  }
}
