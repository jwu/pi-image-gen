/**
 * `/media-gen` 命令：查看通道状态、管理直连凭据、设置推荐顺序。
 *
 * 两条约束：
 * - **凭据正文永不回显**：既不显示已存的 Key，也不把它写进任何提示文本。
 * - 非交互模式（print / json）没有可用 UI，降级成纯文本通知，不做自定义渲染。
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui"
import type { CodexAuth } from "./auth/codex.ts"
import { GrokAuth } from "./auth/grok.ts"
import type { ImageGenAuthStore } from "./auth/store.ts"
import type { Channel, ChannelDeps, ProviderId } from "./channels/types.ts"
import { PROVIDER_IDS } from "./channels/types.ts"
import { availableModels, describeModel, recommendationOrder, selectionSummary, type ImageModelDefinition } from "./models.ts"
import { chooseModel, shortName } from "./preferences.ts"
import { describeVideoModel, discoverVideos, type VideoCatalog } from "./video/magpie.ts"
import { OPENAI_KEY_SOURCE_LABELS, detectOpenAiKeySource } from "./channels/openai.ts"
import { loadConfig, resolveConfigPath, updateConfig, type ImageGenConfig } from "./config.ts"
import { ImageGenError } from "./util/errors.ts"
import { openBrowser } from "./util/browser.ts"

export interface ImageGenCommandOptions {
  channels: readonly Channel[]
  store: ImageGenAuthStore
  grokAuth: GrokAuth
  codexAuth: CodexAuth
  createDeps: (ctx: ExtensionContext, config: ImageGenConfig) => ChannelDeps
  /** 打开授权链接。测试注入假实现，避免真去启动浏览器。 */
  openBrowser?: (url: string) => boolean
  refreshModels?: (ctx: ExtensionContext, localOnly?: boolean) => Promise<{ images: ImageModelDefinition[]; videos: VideoCatalog; warnings?: string[] } | void>
}

const USAGE = [
  "Usage:",
  "  /media-gen                            show channel status",
  "  /media-gen login [codex|grok|openai]  sign in / save a key (prompts when omitted)",
  "  /media-gen logout [codex|grok|openai] remove stored credentials (prompts when omitted)",
  "  /media-gen model [image_gen|video_gen] [shortname|full-id|clear]  choose a default model (tool defaults to image_gen for legacy names)",
  "  /media-gen provider [rule] [channel1 channel2 ...|clear]  order channels for a short name, prefix* or *",
  "  /media-gen default [channel]          list this channel first for * (legacy)",
  "  /media-gen prefer [full-id|clear name] shortcut for an exact provider rule",
  "  /media-gen key [sk-...]               shortcut for `login openai`",
].join("\n")

function parseProvider(value: string | undefined): ProviderId | undefined {
  if (value === undefined) return undefined
  return (PROVIDER_IDS as readonly string[]).includes(value) ? (value as ProviderId) : undefined
}

// ---------------------------------------------------------------------------
// Tab 补全
// ---------------------------------------------------------------------------

interface Completion {
  value: string
  label: string
  description?: string
}

const SUBCOMMANDS: readonly Completion[] = [
  { value: "status", label: "status", description: "Show channel status" },
  { value: "login", label: "login", description: "Sign in to Codex or Grok" },
  { value: "key", label: "key", description: "Save an OpenAI API key" },
  { value: "logout", label: "logout", description: "Remove a stored credential" },
  { value: "default", label: "default", description: "Prioritize a channel for short names" },
  { value: "model", label: "model", description: "Choose the default image or video model" },
  { value: "provider", label: "provider", description: "Order channels for a short name, prefix* or *" },
  { value: "prefer", label: "prefer", description: "Choose a channel for one image model" },
]

const LOGIN_TARGETS: readonly Completion[] = [
  { value: "codex", label: "codex", description: "ChatGPT subscription" },
  { value: "grok", label: "grok", description: "x.ai subscription" },
  { value: "openai", label: "openai", description: "OpenAI API key" },
]

const CHANNEL_TARGETS: readonly Completion[] = [
  { value: "magpie", label: "magpie", description: "Magpie image models registered in Pi" },
  ...LOGIN_TARGETS,
]

const TOOLS = ["image_gen", "video_gen"] as const
const CLEAR = { value: "clear", label: "clear", description: "Remove this preference" }

type CatalogIds = Record<typeof TOOLS[number], string[]>

function modelChoices(ids: string[]) {
  return [...new Set(ids.map(shortName)), ...ids]
}

/**
 * Tab 补全。
 *
 * 收到的 `argumentText` 是**光标前的完整参数串**（例如 `"login c"`），而且返回项的 `value`
 * 会替换整串 —— 所以二级补全必须给出 `"login codex"`，只给 `"codex"` 会把前面的 `login` 吃掉。
 */
export function completeImageGenArguments(argumentText: string, catalog?: CatalogIds): Completion[] | null {
  const lastSpace = argumentText.lastIndexOf(" ")

  // 还没输入空格：补全子命令。
  if (lastSpace === -1) {
    const matches = SUBCOMMANDS.filter((item) => item.value.startsWith(argumentText))
    return matches.length > 0 ? [...matches] : null
  }

  const head = argumentText.slice(0, lastSpace).trim()
  const partial = argumentText.slice(lastSpace + 1)

  const [command, target, ...channels] = head.split(/\s+/)
  let targets: readonly Completion[]
  switch (command) {
    case "model":
      if (!target) targets = TOOLS.map(value => ({ value, label: value }))
      else if ((target === "image_gen" || target === "video_gen") && !channels.length) {
        targets = [...modelChoices(catalog?.[target] ?? []).map(value => ({ value, label: value })), CLEAR]
      } else return null
      break
    case "provider": {
      const ids = catalog ? [...catalog.image_gen, ...catalog.video_gen] : []
      if (!target) {
        targets = [{ value: "*", label: "*", description: "All model names" },
          ...[...new Set(ids.map(shortName))].map(value => ({ value, label: value }))]
      } else if (channels.includes("clear")) return null
      else {
        const paths = [...new Set(ids.map(channelPath))].filter(path => path.includes("/"))
        targets = [...CHANNEL_TARGETS, ...paths.map(value => ({ value, label: value })), ...(channels.length ? [] : [CLEAR])]
          .filter(item => !channels.includes(item.value))
      }
      break
    }
    case "login":
    case "logout":
      if (target) return null
      targets = LOGIN_TARGETS
      break
    case "default":
      if (target) return null
      targets = CHANNEL_TARGETS
      break
    // `key` 后面是自由输入的密钥，不做补全。
    default:
      return null
  }

  const matches = targets
    .filter((item) => item.value.startsWith(partial))
    .map((item) => ({
      value: `${head} ${item.value}`,
      label: item.value,
      ...(item.description !== undefined ? { description: item.description } : {}),
    }))
  return matches.length > 0 ? matches : null
}

async function statusText(options: ImageGenCommandOptions, ctx: ExtensionContext): Promise<string> {
  let config: ImageGenConfig
  try {
    config = await loadConfig()
  } catch (error) {
    return error instanceof ImageGenError ? error.message : "Could not read the config."
  }

  const deps = options.createDeps(ctx, config)
  const snapshot = await options.refreshModels?.(ctx)
  const models = snapshot?.images ?? await availableModels(options.channels, deps, config)
  const lines = ["Available image models (in preference order):"]
  for (const warning of snapshot?.warnings ?? []) lines.push(`Warning: ${warning}`)
  lines.push(...selectionSummary(models, config))
  const video = config.defaultModels?.video_gen
  if (video) {
    try {
      const choice = snapshot && chooseModel(video, snapshot.videos.models.map(model => model.id), config)
      lines.push(`Default video model: ${choice?.id ?? video}`)
      if (choice?.warning) lines.push(`Warning: ${choice.warning}`)
    } catch (error) {
      if (!(error instanceof ImageGenError)) throw error
      lines.push(`Default video model: ${video} (unavailable)`)
    }
  }
  const rules = Object.entries(config.defaultProviders ?? {})
  if (rules.length) {
    lines.push("Provider rules:")
    for (const [rule, channels] of rules) lines.push(`- ${rule} → ${channels.join(" -> ")}`)
  }
  if (models.length === 0) lines.push("- none")
  for (const model of models) lines.push(`- ${describeModel(model)}`)
  if (snapshot) {
    const { models, unsupported, error } = snapshot.videos
    lines.push("Available video models (Magpie):")
    if (!models.length) lines.push(`- ${error ?? "no supported video models"}`)
    for (const model of models) lines.push(`- ${describeVideoModel(model)}`)
    for (const id of unsupported) lines.push(`- ${id} (not supported yet)`)
  }
  lines.push("Image channels:")

  for (const channel of options.channels) {
    if (channel.id === "magpie") {
      const detail = models.some((model) => model.channel.id === "magpie")
        ? "managed by Magpie"
        : `not configured - ${channel.loginHint}`
      lines.push(`- magpie: ${detail}`)
      continue
    }
    if (channel.id === "openai") {
      // 只回报来源，从不回报内容。
      const source = await detectOpenAiKeySource(deps).catch(() => "none" as const)
      const detail =
        source === "none"
          ? `not configured - ${channel.loginHint}`
          : `configured (${OPENAI_KEY_SOURCE_LABELS[source]})`
      lines.push(`- openai: ${detail}`)
      continue
    }
    if (channel.id === "grok") {
      const status = await options.grokAuth.status().catch(() => ({ configured: false, expired: false }))
      const detail = status.configured
        ? status.expired
          ? "signed in (credential expired; refreshes on next generation)"
          : "signed in"
        : `not signed in - ${channel.loginHint}`
      lines.push(`- grok: ${detail}`)
      continue
    }
    if (channel.id === "codex") {
      const status = await options
        .codexAuth
        .status()
        .catch(() => ({ configured: false, expired: false }))
      const detail = status.configured
        ? status.expired
          ? "signed in (credential expired; refreshes on next generation)"
          : "signed in"
        : `not signed in - ${channel.loginHint}`
      lines.push(`- codex: ${detail}`)
      continue
    }
  }

  lines.push(`Recommendation order: ${recommendationOrder(config).join(" -> ")}`)
  lines.push(`Output directory: <cwd>/${config.outputDir}/`)
  lines.push(`Config file: ${resolveConfigPath()}`)
  lines.push(`Credential file: ${options.store.path}`)
  return lines.join("\n")
}

async function loginGrok(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
): Promise<void> {
  ctx.ui.notify("Starting Grok authorization...", "info")
  try {
    await options.grokAuth.login((code) => {
      // device code 的链接里已经带了 user code，自动打开能省掉手输。
      const opened = (options.openBrowser ?? openBrowser)(code.verificationUrl)
      const minutes = Math.round(code.expiresInSeconds / 60)
      ctx.ui.notify(
        opened
          ? `Opened ${code.verificationUrl} in your browser. Confirm the code ${code.userCode} (valid for ${minutes} minutes).`
          : `Open ${code.verificationUrl} and enter the code ${code.userCode} (valid for ${minutes} minutes).`,
        "info",
      )
    })
    ctx.ui.notify("Grok sign-in complete.", "info")
  } catch (error) {
    ctx.ui.notify(error instanceof ImageGenError ? error.message : "Grok sign-in failed.", "error")
  }
}

async function loginCodex(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
): Promise<void> {
  ctx.ui.notify("Starting Codex authorization (local callback on 127.0.0.1:1455)...", "info")
  try {
    await options.codexAuth.login((prompt) => {
      // 回调在 127.0.0.1:1455 上等着，所以必须在**本机**浏览器里打开。
      const opened = (options.openBrowser ?? openBrowser)(prompt.url)
      ctx.ui.notify(
        opened
          ? `Opened the authorization page in your browser. If nothing happened, open this URL:\n${prompt.url}`
          : `Open this URL in your browser to authorize. It redirects back to this machine when done:\n${prompt.url}`,
        "info",
      )
    })
    ctx.ui.notify("Codex sign-in complete.", "info")
  } catch (error) {
    ctx.ui.notify(error instanceof ImageGenError ? error.message : "Codex sign-in failed.", "error")
  }
}

const LOGIN_CHOICES = [
  { id: "codex", label: "Codex  -  ChatGPT subscription (browser sign-in)" },
  { id: "grok", label: "Grok  -  x.ai subscription (device code)" },
  { id: "openai", label: "OpenAI API key  -  paste a key" },
] as const

/**
 * 无参数时给选择界面，与 pi 的 `/login` 一致（API Key 也在里面，它也是一种“登录”）。
 * `/media-gen login codex` 这类显式写法仍然可用，方便脚本与非交互场景。
 */
async function loginInteractively(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Usage: /media-gen login <codex|grok|openai>", "warning")
    return
  }
  const selected = await ctx.ui.select(
    "Sign in to which channel?",
    LOGIN_CHOICES.map((choice) => choice.label),
  )
  if (selected === undefined) return
  const choice = LOGIN_CHOICES.find((item) => item.label === selected)
  if (choice === undefined) return
  if (choice.id === "codex") await loginCodex(options, ctx)
  else if (choice.id === "grok") await loginGrok(options, ctx)
  else await saveOpenAiKey(options, ctx, undefined)
}

async function saveOpenAiKey(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
  inline: string | undefined,
): Promise<void> {
  let value = inline
  if (value === undefined || value.trim().length === 0) {
    if (!ctx.hasUI) {
      ctx.ui.notify("Cannot prompt for a key in non-interactive mode. Pass it directly: /media-gen key sk-...", "error")
      return
    }
    value = await ctx.ui.input("OpenAI API Key", "sk-...")
    if (value === undefined) return
  }
  const key = value.trim()
  if (key.length === 0) {
    ctx.ui.notify("No key provided; nothing changed.", "warning")
    return
  }
  await options.store.set("openai", { type: "api_key", key })
  ctx.ui.notify("Saved the OpenAI API key (value not echoed).", "info")
}

async function removeCredential(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
  target: string,
): Promise<boolean> {
  if (target === "codex") {
    await options.codexAuth.logout()
    ctx.ui.notify("Removed the stored Codex credential.", "info")
    return true
  }
  if (target === "grok") {
    await options.grokAuth.logout()
    ctx.ui.notify("Removed the stored Grok credential.", "info")
    return true
  }
  if (target === "openai") {
    await options.store.delete("openai")
    ctx.ui.notify("Removed the stored OpenAI key.", "info")
    return true
  }
  return false
}

/** 插件自己存下来的凭据，用于登出选择。环境变量里的 `OPENAI_API_KEY` 不归这里管。 */
async function storedCredentials(
  options: ImageGenCommandOptions,
): Promise<Array<{ id: string; label: string }>> {
  const stored: Array<{ id: string; label: string }> = []

  const codex = await options.codexAuth.status().catch(() => ({ configured: false }))
  if (codex.configured) stored.push({ id: "codex", label: "Codex (ChatGPT subscription)" })

  const grok = await options.grokAuth.status().catch(() => ({ configured: false }))
  if (grok.configured) stored.push({ id: "grok", label: "Grok (x.ai)" })

  const credential = await options.store.read("openai").catch(() => undefined)
  if (credential?.type === "api_key") stored.push({ id: "openai", label: "OpenAI API key" })

  return stored
}

async function logout(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
  target: string | undefined,
): Promise<void> {
  if (target === undefined) {
    const stored = await storedCredentials(options)
    if (stored.length === 0) {
      ctx.ui.notify("No stored credentials to remove.", "info")
      return
    }
    if (!ctx.hasUI) {
      ctx.ui.notify("Usage: /media-gen logout <codex|grok|openai>", "warning")
      return
    }
    const selected = await ctx.ui.select(
      "Remove which credential?",
      stored.map((item) => item.label),
    )
    if (selected === undefined) return
    const choice = stored.find((item) => item.label === selected)
    if (choice === undefined) return
    await removeCredential(options, ctx, choice.id)
    return
  }

  if (!(await removeCredential(options, ctx, target))) {
    ctx.ui.notify("Usage: /media-gen logout <codex|grok|openai>", "warning")
  }
}

async function modelIds(options: ImageGenCommandOptions, ctx: ExtensionCommandContext, config: ImageGenConfig, tool: typeof TOOLS[number]) {
  const snapshot = await options.refreshModels?.(ctx)
  if (snapshot) return (tool === "image_gen" ? snapshot.images : snapshot.videos.models).map(model => model.id)
  const deps = options.createDeps(ctx, config)
  const models = tool === "image_gen"
    ? await availableModels(options.channels, deps, config)
    : (await discoverVideos(deps)).models
  return models.map(model => model.id)
}

async function setModel(options: ImageGenCommandOptions, ctx: ExtensionCommandContext, args: string[]) {
  let tool = args[0]
  if (!tool) {
    if (!ctx.hasUI) return ctx.ui.notify(USAGE, "warning")
    tool = await ctx.ui.select("Choose a tool", [...TOOLS])
    if (!tool) return
  } else if (tool === "image_gen" || tool === "video_gen") {
    args = args.slice(1)
  } else {
    tool = "image_gen" // 兼容 model <name>。
  }
  if ((tool !== "image_gen" && tool !== "video_gen") || args.length > 1 || (!args.length && !ctx.hasUI)) {
    return ctx.ui.notify(USAGE, "warning")
  }
  const config = await loadConfig()
  let choice = args[0]
  if (choice !== "clear") {
    const ids = await modelIds(options, ctx, config, tool)
    const choices = [...modelChoices(ids), "clear"]
    choice ??= await ctx.ui.select(`Default model for ${tool} (short names follow provider rules)`, choices)
    if (!choice) return
    if (!choices.includes(choice)) return ctx.ui.notify(`Invalid selection. Use /media-gen model ${tool} to choose an available model.`, "warning")
  }
  const defaultModels = { ...(await loadConfig()).defaultModels }
  if (choice === "clear") delete defaultModels[tool]
  else defaultModels[tool] = choice
  await updateConfig({ defaultModels })
  ctx.ui.notify(choice === "clear" ? `Default model cleared for ${tool}.` : `Default model for ${tool}: ${choice}`, "info")
}

function channelPath(id: string) {
  return id.slice(0, id.lastIndexOf("/"))
}

async function saveRule(rule: string, order: string[]) {
  const config = await loadConfig()
  const defaultProviders = { ...config.defaultProviders, [rule]: order }
  if (order.length === 1 && order[0] === "clear") delete defaultProviders[rule]
  await updateConfig({ defaultProviders })
  return Object.hasOwn(defaultProviders, rule)
    ? `${rule} → ${order.join(" -> ")}`
    : `Channel preference cleared for ${rule}.`
}

async function setLegacyPreference(options: ImageGenCommandOptions, ctx: ExtensionCommandContext, args: string[]) {
  const config = await loadConfig()
  const ids = await modelIds(options, ctx, config, "image_gen")
  const choices = [...ids, ...Object.keys(config.defaultProviders ?? {}).map(name => `clear ${name}`)]
  let choice = args.join(" ")
  if (!choice && ctx.hasUI && choices.length) {
    choice = await ctx.ui.select("Preferred channel for a model", choices) ?? ""
    if (!choice) return
  }
  if (!choices.includes(choice)) return ctx.ui.notify(USAGE, "warning")
  const message = choice.startsWith("clear ")
    ? await saveRule(choice.slice(6), ["clear"])
    : await saveRule(shortName(choice), [channelPath(choice)])
  ctx.ui.notify(message, "info")
}

async function editOrder(ctx: ExtensionCommandContext, rule: string, current: string[], available: string[]) {
  if (ctx.mode !== "tui" || !ctx.ui.custom) {
    const input = await ctx.ui.input(`Channels for ${rule} in priority order, separated by spaces (or clear)`, current.join(" "))
    return input?.trim() ? input.trim().split(/\s+/) : undefined
  }
  const rows = [...new Set([...current, ...available, ...PROVIDER_IDS])]
  const checked = new Set(current)
  let index = 0
  return ctx.ui.custom<string[] | undefined>((tui, theme, _bindings, done) => ({
    invalidate() {},
    render(width) {
      const lines = [
        theme.fg("accent", `Channel priority for ${rule}${checked.size ? "" : " — select at least one channel"}`),
        "↑/↓ select · Space toggle · Shift+↑/↓ move · Enter save · Esc cancel",
        ...rows.map((row, i) => {
          const line = `${index === i ? "›" : " "} [${checked.has(row) ? "x" : " "}] ${row}`
          return index === i ? theme.fg("accent", line) : line
        }),
      ]
      return lines.map(line => truncateToWidth(line, width))
    },
    handleInput(data) {
      if (matchesKey(data, "escape")) return done(undefined)
      if (matchesKey(data, "enter")) {
        if (checked.size) return done(rows.filter(row => checked.has(row)))
        return
      }
      const row = rows[index]!
      if (matchesKey(data, "space")) {
        if (checked.has(row)) checked.delete(row)
        else checked.add(row)
      } else {
        const move = matchesKey(data, "shift+up") || matchesKey(data, "shift+down")
        const delta = matchesKey(data, "up") || matchesKey(data, "shift+up") ? -1
          : matchesKey(data, "down") || matchesKey(data, "shift+down") ? 1 : 0
        const next = index + delta
        if (!delta || next < 0 || next >= rows.length) return
        if (move) rows.splice(next, 0, ...rows.splice(index, 1))
        index = next
      }
      tui.requestRender()
    },
  }))
}

async function setProvider(options: ImageGenCommandOptions, ctx: ExtensionCommandContext, args: string[]) {
  let [rule, ...order] = args
  if (!order.length) {
    if (!ctx.hasUI) return ctx.ui.notify(USAGE, "warning")
    const config = await loadConfig()
    const rules = config.defaultProviders ?? {}
    if (!rule) {
      const add = "Add a rule"
      const selected = await ctx.ui.select("Provider rules", [add, ...Object.keys(rules)])
      if (!selected) return
      rule = selected === add ? (await ctx.ui.input("Short name, prefix* or *", "gpt-image-*"))?.trim() : selected
      if (!rule) return
    }
    const current = Object.hasOwn(rules, rule) ? rules[rule]! : []
    if (current.length) {
      const action = await ctx.ui.select(`${rule} → ${current.join(" -> ")}`, ["Edit channel order", "Remove rule"])
      if (!action) return
      if (action === "Remove rule") order = ["clear"]
    }
    if (!order.length) {
      const snapshot = await options.refreshModels?.(ctx)
      const ids = snapshot ? [...snapshot.images, ...snapshot.videos.models].map(model => model.id)
        : (await Promise.all(TOOLS.map(tool => modelIds(options, ctx, config, tool)))).flat()
      const edited = await editOrder(ctx, rule, current, ids.map(channelPath))
      if (!edited) return
      order = edited
    }
  }
  if (!rule) return ctx.ui.notify(USAGE, "warning")
  ctx.ui.notify(await saveRule(rule, order), "info")
}

async function setDefault(
  options: ImageGenCommandOptions,
  ctx: ExtensionCommandContext,
  value: string | undefined,
): Promise<void> {
  let provider = parseProvider(value)
  if (provider === undefined && value !== undefined) {
    ctx.ui.notify(`Unknown channel: ${value}`, "error")
    return
  }
  if (provider === undefined) {
    if (!ctx.hasUI) {
      ctx.ui.notify(`Usage: /media-gen default <${PROVIDER_IDS.join("|")}>`, "warning")
      return
    }
    const choice = await ctx.ui.select("Show models from this channel first", [...PROVIDER_IDS])
    if (choice === undefined) return
    provider = parseProvider(choice)
    if (provider === undefined) return
  }
  try {
    const previous = (await loadConfig()).defaultProviders?.["*"] ?? []
    await saveRule("*", [...new Set([provider, ...previous, ...PROVIDER_IDS])])
    ctx.ui.notify(`Models from ${provider} will be listed first.`, "info")
  } catch (error) {
    ctx.ui.notify(error instanceof ImageGenError ? error.message : "Could not write the config.", "error")
  }
}

export function registerImageGenCommand(pi: ExtensionAPI, options: ImageGenCommandOptions) {
  // 补全只读取最近的命令快照，按 Tab 时不请求网关。
  let catalog: CatalogIds | undefined
  const refresh = options.refreshModels
  if (refresh) {
    options = { ...options, refreshModels: async (ctx, localOnly) => {
      const snapshot = await refresh(ctx, localOnly)
      if (snapshot) catalog = {
        image_gen: snapshot.images.map(model => model.id),
        video_gen: snapshot.videos.models.map(model => model.id),
      }
      return snapshot
    } }
  }
  const command: Parameters<ExtensionAPI["registerCommand"]>[1] = {
    description: "Show image and video models and manage default models and provider rules",
    getArgumentCompletions: text => completeImageGenArguments(text, catalog),
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter((part) => part.length > 0)
      const [subcommand, ...rest] = parts

      try {
        switch (subcommand) {
          case undefined:
          case "status": {
            ctx.ui.notify(await statusText(options, ctx), "info")
            return
          }
          case "login": {
            const target = rest[0]
            if (target === undefined) {
              await loginInteractively(options, ctx)
              return
            }
            if (target === "grok") {
              await loginGrok(options, ctx)
              return
            }
            if (target === "codex") {
              await loginCodex(options, ctx)
              return
            }
            if (target === "openai") {
              // `/media-gen login openai sk-...` 可直接给 key；省略则弹输入框。
              await saveOpenAiKey(options, ctx, rest.slice(1).join(" ").trim() || undefined)
              return
            }
            ctx.ui.notify("Usage: /media-gen login <codex|grok|openai>", "warning")
            return
          }
          case "key": {
            await saveOpenAiKey(options, ctx, rest.join(" ").trim() || undefined)
            return
          }
          case "logout": {
            await logout(options, ctx, rest[0])
            return
          }
          case "model":
            await setModel(options, ctx, rest)
            return
          case "provider":
            await setProvider(options, ctx, rest)
            return
          case "prefer":
            await setLegacyPreference(options, ctx, rest)
            return
          case "default": {
            await setDefault(options, ctx, rest[0])
            return
          }
          default: {
            ctx.ui.notify(USAGE, "warning")
          }
        }
      } catch (error) {
        ctx.ui.notify(error instanceof ImageGenError ? error.message : "Command failed.", "error")
      } finally {
        if (subcommand && subcommand !== "status") await options.refreshModels?.(ctx)
      }
    },
  }
  pi.registerCommand("media-gen", command)
  pi.registerCommand("image-gen", { ...command, description: "Alias for /media-gen" })
  return options.refreshModels
}

export { USAGE as IMAGE_GEN_USAGE }
