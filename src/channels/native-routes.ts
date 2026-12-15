import { magpieCapabilities } from "./magpie-params.ts"
import { magpieChannel, magpieGateway } from "./magpie.ts"
import type { ChannelDeps } from "./types.ts"
import { readLimitedBytes } from "../util/limits.ts"

export type NativeProvider = "openai" | "xai"
export interface NativeRoute {
  native: boolean
  warning?: string
}
export type NativeRoutes = Partial<Record<NativeProvider, NativeRoute>>

/** Only the provider's read-only catalog is probed. Image permissions can still differ. */
async function probe(deps: ChannelDeps, provider: NativeProvider, baseUrl: string, forceNative: boolean, parent?: AbortSignal): Promise<NativeRoute> {
  const timeout = AbortSignal.timeout(3500)
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
  const name = provider === "openai" ? "OpenAI" : "xAI"
  const limits = provider === "openai"
    ? "Standard Images selected (n≤4, no streaming, moderation or safetyIdentifier)."
    : "Pi's standard Images adapter selected (n=1, default settings, references only where listed)."
  const failed = (reason: string): NativeRoute => ({
    native: forceNative,
    warning: `Magpie ${name} native forwarding check failed (${reason}). ${forceNative ? "Native forwarding is explicitly required. Requests may fail." : limits} Check Magpie access and run /media-gen to refresh.`,
  })
  try {
    const gateway = await Promise.race([
      magpieGateway(deps, signal, baseUrl),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ])
    if (!gateway) return failed("missing gateway credentials")
    const response = await deps.fetch(`${gateway.base}/magpie/native/${provider}/v1/models`, {
      method: "GET", headers: gateway.headers, redirect: "error", signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return failed(response.status === 403 ? "HTTP 403, check Select none and key permissions" : `HTTP ${response.status}`)
    }
    const data = JSON.parse(new TextDecoder().decode(await readLimitedBytes(response, 2 * 1024 * 1024)))
    if (!Array.isArray(data?.data)) return failed("invalid model catalog")
    return { native: true }
  } catch {
    return failed(signal.aborted ? "timeout" : "gateway or model catalog unavailable")
  }
}

export async function discoverNativeRoutes(deps: ChannelDeps, models: readonly {
  id: string; baseUrl: string; input: readonly string[]
}[], openAiPreference?: boolean, signal?: AbortSignal): Promise<NativeRoutes> {
  const routes: NativeRoutes = {}
  await Promise.all((["openai", "xai"] as const).map(async provider => {
    const model = models.find(m => magpieCapabilities(m, magpieChannel.capabilities).magpieApi === provider)
    if (!model) return
    if (provider === "openai" && openAiPreference === false) {
      routes.openai = { native: false }
      return
    }
    routes[provider] = await probe(deps, provider, model.baseUrl, provider === "openai" && openAiPreference === true, signal)
  }))
  return routes
}

export function routeWarnings(routes: NativeRoutes): string[] {
  return Object.values(routes).flatMap(route => route.warning ? [route.warning] : [])
}
