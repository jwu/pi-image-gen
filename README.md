# pi-media-gen

Pi 的媒体生成扩展。`image_gen` 支持文生图和参考图编辑。`video_gen` 通过 Magpie 生成视频，支持文字描述和单张首帧图片，输出本地 MP4。

默认优先推荐 Magpie。图片生成支持默认模型、同名模型的渠道偏好和完整 ID。下表列出图片通道，视频配置见[视频生成](#视频生成)。

| 通道     | 上游                                    | 凭据                                                    |
| -------- | --------------------------------------- | ------------------------------------------------------- |
| `magpie` | Pi 中注册的 `magpie-images`              | 复用 Magpie 已配置的账号，无需在插件里再登录             |
| `codex`  | `chatgpt.com/backend-api/codex/images/*` | 插件自己的 ChatGPT OAuth（`/media-gen login codex`）      |
| `grok`   | `api.x.ai/v1/images/*`                  | 插件自己的 x.ai 设备码登录（`/media-gen login grok`）     |
| `openai` | `{OPENAI_BASE_URL}/images/*`            | `OPENAI_API_KEY` 环境变量，或插件保存的 Key              |

直连通道使用自己的凭据。通过 `/media-gen login` 保存的凭据位于 `<agent-dir>/media-gen/auth.json`。

## 安装

```bash
# 从 npm
pi install npm:@johnnywu/pi-media-gen

# 或从 git
pi install git:github.com/jwu/pi-media-gen

# 本地试用，不写任何配置
pi -e /path/to/pi-media-gen
```

装好后：

- 让 agent 生成图片。每次调用 `image_gen` 都要传 `prompt`，设置默认图片模型后可省略 `model`。
- `/media-gen` 查看可用的图片和视频模型、每个模型的参数和通道状态。发现支持的视频模型后，Pi 会注册 `video_gen`。

## 从 pi-image-gen 升级

从 npm 安装过旧版的用户，请先结束旧会话中的登录和生成任务，再在终端切换包。两个包都注册 `image_gen`，避免同时启用。

```bash
pi remove npm:@johnnywu/pi-image-gen
pi install npm:@johnnywu/pi-media-gen
```

重新启动 Pi 或执行 `/reload`，用 `/media-gen` 查看已配置的模型。原命令 `/image-gen` 仍可使用，`image_gen` 的名称和参数保持不变。

加载扩展时会将 `<agent-dir>/image-gen/` 下的 `config.json` 和 `auth.json` 分别迁入 `<agent-dir>/media-gen/`。新目录已有同名文件时使用新文件并保留旧文件。通过环境变量指定的文件仍在原处使用。旧的 `PI_IMAGE_GEN_CONFIG_FILE` 和 `PI_IMAGE_GEN_AUTH_FILE` 继续生效，同时设置时优先使用对应的 `PI_MEDIA_GEN_*` 变量。

## 首选 Magpie

在 Magpie 的 Settings → Images 启用图片模型，并将它们接入 Pi。重载 Pi 后，`/media-gen` 会列出可用的 Magpie 模型。
完整的 `model` 字段包含渠道前缀。第一个 `/` 后面的内容是上游的完整模型 ID。Agent 能在工具说明中看到可选模型及参数，模型枚举会在会话启动、重载和执行 `/media-gen` 命令后刷新。

```js
// 按 Magpie 的写法指定比例和档位，换算后请求 3840x2160
image_gen({ model: "magpie/codex/gpt-image-2", prompt: "窗边的橘猫", size: "16:9", resolution: "4K", quality: "high" })

// 精确像素与背景
image_gen({ model: "magpie/codex/gpt-image-2", prompt: "水彩猫咪贴纸", size: "1024x1024", background: "transparent" })

// xAI 原生参数由 Magpie 转发
image_gen({ model: "magpie/xai/grok-imagine-image-2.0", prompt: "海滨城市夜景", aspectRatio: "21:9", resolution: "1.5k", n: 2 })

// 单图编辑沿用输入比例
image_gen({ model: "magpie/xai/grok-imagine-image", prompt: "画成水彩", reference_images: ["cat.png"] })

// 走直连渠道，指定尺寸和质量
image_gen({ model: "codex/gpt-image-2", prompt: "窗边的橘猫", size: "1536x1024", quality: "high" })
```

**旧调用迁移**  原先的 `{ provider: "magpie", model: "codex/gpt-image-2" }` 改为 `{ model: "magpie/codex/gpt-image-2" }`。单独使用 `codex/gpt-image-2` 将走插件的 Codex 直连登录。独立的 `provider` 入参仍会被拒绝。

### 按工具选模型，按模型选渠道

运行 `/media-gen model`，先选 `image_gen` 或 `video_gen`，再选择默认模型。短名跟随渠道规则，完整 ID 固定到指定渠道。运行 `/media-gen provider` 可添加、编辑或删除规则。终端里用空格勾选渠道，Shift+↑/↓ 调整顺序，Enter 保存，Esc 取消。

也可以直接输入命令。下面的设置让 GPT Image 2 优先使用 Magpie 的 Codex 订阅，其他 GPT Image 模型优先使用 Magpie 的 OpenAI API。Grok 图片和视频共享同一条规则。

```text
/media-gen provider gpt-image-2 magpie/codex codex magpie/openai openai
/media-gen provider gpt-image-* magpie/openai openai
/media-gen provider grok-* magpie/xai grok
/media-gen model image_gen gpt-image-2
/media-gen model video_gen grok-imagine-video-1.5
```

```js
image_gen({ prompt: "窗边的橘猫" })
image_gen({ prompt: "窗边的橘猫", model: "gpt-image-2" })
image_gen({ prompt: "窗边的橘猫", model: "magpie/openai/gpt-image-2" })
video_gen({ prompt: "橘猫抬起爪子，轻轻拍了一下窗玻璃" })
```

1. 省略模型时读取对应工具的默认值。新建任务且未配置默认值时，必须传入模型。
2. 完整 ID 直接选择指定渠道。短名取完整 ID 的最后一段，依次匹配精确名称、最长的前缀规则、全局 `*`。只使用命中的第一条规则。没有规则时使用内置推荐顺序。
3. 在该工具的可用目录中，按规则顺序选择同名模型。根渠道 `magpie` 包括其下所有供应商。要锁定订阅，请只列 `magpie/codex` 等具体路径。匹配规则中的渠道都不可用时会报错，其他可用渠道仍可通过完整 ID 显式选择。
4. 跳过未注册或未配置的渠道时会提示。若从 Codex 或 Grok 订阅转到可能收费的 API，提交前需要交互确认，非交互模式下停止。模型目录无法保证额度或实际生成权限，提交后失败不会自动重试。

执行 `/media-gen` 查看配置与当前选择。`/media-gen provider grok-* clear` 删除一条规则，`/media-gen model video_gen clear` 清除视频默认模型。清除规则后更宽泛的规则可能生效。

## 视频生成

在 Magpie 中配置可生成视频的 xAI 账户，并将 Magpie Images 接入 Pi。重载 Pi 后用 `/media-gen` 查看 `Available video models (Magpie)`。扩展使用 Pi 注册的 `magpie-images` 连接，通过网关的 `GET /v1/models?kind=video` 刷新视频目录。`/media-gen login grok` 只配置直连图片服务。

0.5.0 识别 `magpie/xai/grok-imagine-video`、`magpie/xai/grok-imagine-video-1.5` 和 `magpie/xai/grok-imagine-video-1.5-lite`。工具只列出当前网关返回的适配模型。模型出现在目录中不代表账户有额度。各款模型的时长、尺寸与首帧组合仍需实机验证，提交任务可能产生费用。

```js
// 文生视频，使用模型默认时长和尺寸
video_gen({ model: "magpie/xai/grok-imagine-video", prompt: "镜头沿湖面缓慢前进，晨雾逐渐散开" })

// 图生视频，仅用于列出 firstFrame 的模型
video_gen({
  model: "magpie/xai/grok-imagine-video",
  prompt: "橘猫慢慢睁开眼睛，镜头固定",
  firstFrame: "cat.png",
  duration: 6,
  size: "1280x720",
  outputPath: "generated/cat.mp4"
})
```

新建时必填 `prompt`（最多 12,000 字符），配置 `defaultModels.video_gen` 后可省略 `model`。可选的 `duration` 为正整数秒，`size` 可选 `1280x720` 或 `720x1280`，实际时长和像素由上游决定。`firstFrame` 接受一张本地 PNG 或 JPEG，最大 20 MiB。相对路径从当前工作目录解析。

工具会显示任务 ID 和进度，每次最多等待 10 分钟。若返回 `status: "pending"`，用返回的 `jobId` 继续查询。续查只能另传 `outputPath`，不会重新生成。用户中止仅停止本地等待或下载，上游任务可能继续运行并计费。提交超时且没有拿到 ID 时，先在 Magpie 核对任务，避免重复扣费。

```js
// 用实际任务 ID 替换示例值
video_gen({ jobId: "video_xai.example.123.abc", outputPath: "generated/cat.mp4" })
```

下载成功后，`status` 为 `completed`，`paths[0]` 是文件的绝对路径，`bytes` 是文件大小。默认保存到 `generated/`，可用 `outputDir` 修改。`outputPath` 接受目录或新的 `.mp4` 文件名。视频最大 512 MiB，使用同目录临时文件和硬链接防止覆盖已有文件。若目标文件系统不支持硬链接，可凭 ID 改到支持硬链接的目录续查下载。

## 直连登录

**Codex（用 ChatGPT 订阅生图）**：

```
/media-gen login codex
```

会启动一个本地回调服务（`127.0.0.1:1455`）并**自动在浏览器里打开授权页**，登录完成后会自动回到本机。
用的是 Codex CLI 的公开 client（PKCE），凭据存在插件自己的文件里。

> 端口 1455 如果被 Codex CLI 占着，会直接报错并告诉你是这个原因 —— 关掉那个进程再试。
> 回调地址是 `127.0.0.1`，记得让代理软件把它排除在外（`NO_PROXY`），否则回调可能被代理拦掉。

**Grok（x.ai 订阅）**：

```
/media-gen login grok
```

会自动打开授权页面，确认页面上显示的代码即可（链接里已经带上了 code，通常不用手输）。
因为是 device code 流程，**这个链接在另一台设备上打开也行** —— 比如在服务器上跑 pi 时，
可以用自己电脑的浏览器完成授权。

**OpenAI API Key**：

```
/media-gen login          # 选单里选 “OpenAI API key”
/media-gen login openai   # 同上，直接进入输入框
/media-gen key sk-...     # 快捷方式，适合脚本
```

也可以直接用 `OPENAI_API_KEY` 环境变量（优先级最高）：`OPENAI_API_KEY` → 插件凭据文件。

## Magpie 模型能力

| 完整模型 ID | 张数 | 尺寸与分辨率 | 其他参数 |
| --- | --- | --- | --- |
| `magpie/codex/gpt-image-2` | 1–4 | 精确像素，或比例配合 `1K`、`2K`、`4K` | `quality` 到 `high`，`background`，最多 5 张参考图 |
| `magpie/xai/grok-imagine-image` | 1–10 | 枚举比例，`1K`、`1.5K`、`2K` | 最多 5 张参考图 |
| `magpie/openai/gpt-image-2` 和 `-2026-04-21` 快照 | 1–4 | 精确像素或比例加档位 | 最多 16 张参考图，支持 `mask`、`background`、`quality` 到 `high` |
| `magpie/openai/gpt-image-2.5-{flare,sunburst}` 和 `-2026-09-08` 快照 | 1–4 | 同上 | 另支持 `markup`、`quality` 到 `max` |
| `magpie/openai/gpt-image-2.6-{flare,sunburst}` | 1–4 | 同上 | 支持 `mask`、`markup`、`complexity`，`quality` 到 `high` |
| `magpie/xai/grok-imagine-image-2.0` | 1–10 | 枚举比例，`1K`、`1.5K`、`2K` | 最多 5 张参考图，`quality` 可选 `auto`、`low`、`medium` |
| 其他 Magpie 模型 | 1 | 模型默认 | Pi 声明图片输入时最多 5 张 PNG 或 JPEG |

上表已适配的 Codex、OpenAI 和 xAI 模型可用 PNG、JPEG、WebP 参考图，单张最多 20 MiB，合计最多 40 MiB。表中张数是请求上限。Codex 订阅可能少返回，xAI 编辑接口的实际张数上限也取决于上游。`/media-gen` 会列出当前可用的模型和支持的参数值。

- **Codex** 通过 Magpie 标准 Images 接口生成和编辑。指定像素时单独使用 `size`。比例可写在 `size` 或 `aspectRatio`，范围为 1:3 至 3:1。只给比例时按 1K 换算，只给档位时按正方形换算。插件按 Magpie 0.1.6192 的规则计算像素，4K 的 16:9 为 3840×2160，正方形为 2880×2880。省略尺寸和档位或指定 `resolution: "auto"` 时交给上游决定。插件不读取 Magpie MCP 的默认分辨率设置。
- **xAI** 需要在 Magpie 中配置支持原生转发的 xAI API Key，按该账号计费。两个 Grok 模型单图编辑都沿用原图比例，多图编辑和文生图可指定比例。仅 Image 2.0 可指定画质。xAI 未提供 OpenAI 风格的遮罩、背景、审核强度或流式预览选项。
- **OpenAI** 优先走 Magpie 原生转发，自动探测失败时使用表中的标准 Images 路由，编辑使用 `/images/edits`。即使在 Magpie 中把聊天模型设为 `Select none`，也可以通过媒体密钥使用这条路径。插件按已适配的完整 ID 提供编辑参数，网关目录中的图片输入声明可能不完整。具体可用性取决于上游账户。
- 所有 Magpie 路径都从 Pi 取得网关地址和认证。请求失败时直接报错，插件不会改用直连凭据或换模型。其他 Magpie 模型继续通过 Pi 的图片适配器调用。

### OpenAI 编辑和预览

```js
image_gen({ model: "magpie/openai/gpt-image-2", prompt: "将遮罩内的杯子换成白瓷杯", references: ["desk.png"], mask: "mask.png", quality: "high", outputFormat: "webp", outputCompression: 85 })
image_gen({ model: "magpie/xai/grok-imagine-image-2.0", prompt: "雨中的阳台", quality: "medium", outputFormat: "jpeg", outputCompression: 90 })
image_gen({ model: "openai/gpt-image-2", prompt: "雨中的阳台", stream: true, partialImages: 2 })
```

OpenAI 直连和 Magpie 的 OpenAI 原生转发支持 `stream`、`partialImages`、`moderation`、`safetyIdentifier` 以及最多 10 张输出。预览通过 Pi 进度事件显示，实际预览数可能少于请求值。只有最终图片会落盘。`returnImage: false` 也会关闭预览图片。

### 原生转发与警告

启动和重载时，插件先用 Pi 注册的图片模型及本地凭据构建工具列表，然后在后台刷新 Magpie 原生路由和视频目录。首次启动时，视频工具会在发现支持的模型后出现。刷新完成前发起图片生成会等待本次探测。使用 `pi --offline` 或 `PI_OFFLINE=1` 可跳过自动联网刷新，手动执行 `/media-gen` 仍会查询网关。

`<agent-dir>/media-gen/catalog.json` 保存最近一次探测的原生路由能力、支持的视频模型及连接指纹，有效期 24 小时。缓存不保存密钥和网关地址。切换凭据、网关、图片模型列表或原生路由偏好后会忽略旧缓存。删除此文件可清空缓存。

后台刷新或执行 `/media-gen` 时，插件只为已适配且已注册的 OpenAI 和 xAI 图像模型读取各自的 `/magpie/native/{provider}/v1/models`。每个提供商探测一次，超时为 3.5 秒。探测不生成图片，也不能确认具体模型额度或编辑权限。

探测失败时，Pi 显示包含原因和受限功能的警告。同一故障不会反复弹出。命令状态、agent 工具说明和相关生成结果的 `warnings` 也会显示警告。OpenAI 降至标准 Images 接口，xAI 降至 Pi 注册的基础图片接口，仅支持单张默认参数，参考图取决于注册信息。恢复权限后执行 `/media-gen` 重新探测。实际生成失败不会自动重试或换路由。

`media-gen/config.json` 中省略 `magpieOpenAiNative` 即为自动模式。`false` 固定标准接口并跳过 OpenAI 探测，`true` 强制原生转发，探测失败时仍有警告。`Select none` 会阻止 OpenAI 原生访问，隐私过滤也可能拒绝 multipart 编辑。

`outputFormat` 控制编码，`outputPath` 只决定保存位置。Grok 和 Codex 的格式与压缩由本地 `sharp` 处理。Magpie 标准 OpenAI 接口在指定压缩率时先请求 PNG，再本地编码为 JPEG 或 WebP。直连和原生 OpenAI 接口直接接收压缩参数。本地编码失败时保留原图并返回警告，编码质量 `0` 在本地按 `1` 处理。

## 直连通道能力对照

内置直连模型包括 `codex/gpt-image-2`、`grok/grok-imagine-image-2.0`、`grok/grok-imagine-image` 和 `openai/gpt-image-2`。直连模型按通道凭据列出，实际访问权限与额度取决于上游账号。

|                        | codex        | grok         | openai        |
| ---------------------- | ------------ | ------------ | ------------- |
| 单次张数 `n`           | 仅 1         | 1–10         | 1–10          |
| 参考图                 | ≤ 5          | ≤ 5          | ≤ 16          |
| `size`                 | ✅           | —            | ✅            |
| `quality`              | 到 `high`    | 仅 2.0，到 `medium` | GPT Image 2 到 `high` |
| `background`           | ✅           | —            | ✅            |
| `moderation`           | —（不发）    | —（不发）    | ✅（默认 low）|
| `aspectRatio`          | —            | ✅           | —             |
| `resolution`           | —            | ✅           | —             |
| WebP 参考图            | ✅           | 本地转 PNG | ✅            |
| 计费                   | 订阅额度     | 订阅额度     | **按量付费**  |

参数与模型不匹配时，插件会在本地报错并列出兼容的已配置模型。请求失败不会自动换渠道或模型。

## 图片工具参数

| 参数          | 说明                                                                 |
| ------------- | -------------------------------------------------------------------- |
| `prompt`      | 必填，1–12000 字                                                      |
| `model`       | 短名或完整 ID，配置 `defaultModels.image_gen` 后可省略 |
| `n`           | 生成几张                                                              |
| `size`        | `auto` 或 `1024x1024`（单边 ≤3840、16 的倍数、比例 1:3–3:1）。已适配的 Magpie 模型还可在这里写比例或档位           |
| `quality`     | `auto` / `low` / `medium` / `high` / `xhigh` / `max`                  |
| `background`  | `auto` / `transparent` / `opaque`                                     |
| `moderation`  | `auto` / `low`，OpenAI 直连默认 `low`，Magpie 原生 OpenAI 默认 `auto` |
| `mask` | 小于 4 MiB 的 PNG，与第一张参考图同尺寸，透明区域标记编辑范围 |
| `markup` | 与第一张参考图同尺寸的透明 PNG 标注层，和 `mask` 互斥 |
| `complexity` | Image 2.6 的规划强度，可选 `low`、`medium`、`high` |
| `outputFormat` | `png`、`jpeg` 或 `webp`，透明背景须用 PNG 或 WebP |
| `outputCompression` | 0–100 的整数，须同时指定 `outputFormat` 为 `jpeg` 或 `webp` |
| `stream` / `partialImages` | `stream: true` 时可请求 0–3 张预览 |
| `safetyIdentifier` | 可选匿名用户标识，OpenAI 使用 `safety_identifier`，Grok 使用 `user`，避免填写个人信息 |
| `aspectRatio` | 如 `16:9`，支持范围见模型清单                                                     |
| `resolution`  | 按模型选择 `auto` / `1K` / `1.5K` / `2K` / `4K`，也接受小写 `k`                                          |
| `references`  | 参考图路径数组，也可用 Magpie 的 `reference_images`，二者只填一项                                          |
| `outputPath`  | 目录，或带图片扩展名的文件路径；默认 `<cwd>/generated/`                |
| `returnImage` | 是否把图片内联返回给模型看，默认 `true`                                |

生成的文件按实际格式落盘（`.png` / `.jpg` / `.webp`），权限 `0600`，工具结果的 `sizes` 与 `paths` 顺序一致，无法读取尺寸时对应项为 `null`。实际尺寸与请求像素不符或返回张数不足时会在 `warnings` 中提示。

## 终端渲染

图片工具卡片支持折叠和展开，两种交互共用同一个状态。

- **键盘**：`ctrl+o`（`app.tools.expand`）切换所有工具卡片，与 `read` / `grep` 的行为一致。
- **鼠标**：fullscreen 模式下点击卡片，单独展开或收起这一张。

折叠时调用行只显示提示词首行（约 80 字符）；展开后显示完整提示词（保留换行）以及显式传入的
`model` / `n` / `size` / `quality` / `aspectRatio` / `references` / `outputPath` 等参数。
结果卡片同理：折叠显示图片数、通道 / 模型、耗时和前三条路径，展开后列出全部路径、warning 与 usage。

## 配置（可选）

`<agent-dir>/media-gen/config.json`，默认目录是 `~/.pi/agent/`：

```jsonc
{
  "defaultModels": {
    "image_gen": "gpt-image-2",
    "video_gen": "grok-imagine-video-1.5"
  },
  "defaultProviders": {
    "gpt-image-2": ["magpie/codex", "codex", "magpie/openai", "openai"],
    "gpt-image-*": ["magpie/openai", "openai"],
    "grok-*": ["magpie/xai", "grok"]
  },
  "outputDir": "generated",                // 相对 cwd
  "timeoutMs": 180000,
  "maxConcurrent": 2,
  "inlineImages": 4                        // 最多内联几张给模型
}
```

内置渠道顺序为 `magpie → codex → grok → openai`。规则只允许末尾一个 `*`，每条规则至少有一个渠道，不允许重复。

读取旧版配置时，`defaultModel` 映射到 `defaultModels.image_gen`，`modelChannels` 转为单渠道精确规则，`defaultProvider` 和 `providerOrder` 合并为全局规则。同名的新条目优先。下次通过命令保存配置时写入新格式，旧版插件无法读取新字段。

旧配置中的 `models` 可以为每个直连通道额外登记一个上游模型 ID，例如 `"models": { "openai": "vendor/my-model" }` 会增加 `openai/vendor/my-model`，沿用 OpenAI 兼容通道的参数校验。Magpie 图片模型由 Pi 发现，视频模型通过同一连接从网关读取。`timeoutMs` 限制单次网关请求，`maxConcurrent` 限制同时执行的图片和视频调用总数。

常用环境变量：

| 变量                      | 作用                                    |
| ------------------------- | --------------------------------------- |
| `OPENAI_API_KEY`          | OpenAI 通道的 Key（优先于插件凭据文件） |
| `OPENAI_BASE_URL`         | 中转地址，默认 `https://api.openai.com/v1` |
| `PI_CODING_AGENT_DIR`     | 改 agent 目录                           |
| `PI_MEDIA_GEN_CONFIG_FILE`| 直接指定 config.json 路径               |
| `PI_MEDIA_GEN_AUTH_FILE`  | 直接指定凭据文件路径                    |

## 命令

| 命令                            | 作用                          |
| ------------------------------- | ----------------------------- |
| `/media-gen`                    | 查看并刷新模型和参数清单，显示直连凭据来源  |
| `/media-gen login`              | 选择通道登录或粘贴 API Key（codex / grok / openai）|
| `/media-gen login codex`        | 直接登录 Codex（脚本/非交互场景用）    |
| `/media-gen login grok`         | 设备码登录 Grok               |
| `/media-gen login openai sk-...`| 直接存入 OpenAI Key           |
| `/media-gen key [sk-...]`       | `login openai` 的快捷方式     |
| `/media-gen logout`             | 列出已存凭据供选择删除        |
| `/media-gen logout <codex\|grok\|openai>` | 直接删除指定凭据   |
| `/media-gen model [工具] [短名或完整 ID]` | 选择默认模型，传 `clear` 清除 |
| `/media-gen provider [规则] [渠道…]` | 按优先顺序设置渠道，传 `clear` 删除规则 |
| `/media-gen default`、`/media-gen prefer` | 兼容旧版全局排序和单渠道偏好命令 |

`/media-gen` 支持 Tab 补全：输入 `/media-gen ` 后按 Tab 列出子命令，`login` / `logout` / `default`
后面继续按 Tab 会列出通道名。（`key` 后面是自由输入，不补全。）

不带参数时，`login` 与 `logout` 会弹出选择界面（与 pi 的 `/login` 一致）；带参数的形式仍然保留，
方便在非交互模式下使用。不带参数的 `logout` 只列出插件自己存下来的凭据 —— `OPENAI_API_KEY`
环境变量不归它管。

## 网络与代理

pi 用 `undici.EnvHttpProxyAgent` 装了**全局 HTTP dispatcher**，所以只要代理在 pi 进程的环境里，插件发出的请求会自动走它：

```jsonc
// ~/.pi/agent/settings.json
{
  "httpProxy": "http://127.0.0.1:7890"
}
```

或者在启动 pi 的终端里 `export HTTPS_PROXY=...`。二者等效 —— `httpProxy` 也只是被写进 `HTTP_PROXY` / `HTTPS_PROXY`。

注意：Node 原生的 `fetch` **不会**自己读这两个环境变量（除非 Node 24+ 开了 `NODE_USE_ENV_PROXY=1`）。插件之所以能走代理，是因为 pi 装了全局 dispatcher；如果哪天直接拿这个包在裸 Node 里跑，需要自己配。

## 安全与成本

- 直连渠道的凭据来自插件自己的 `<agent-dir>/media-gen/auth.json`（目录 `0700`、文件 `0600`、跨进程锁 +
  原子写），以及可选的 `OPENAI_API_KEY` 环境变量。任何提示、日志、工具结果都不回显凭据正文。
- Magpie 网关地址和认证来自 Pi 的模型注册表。直连渠道通过 `/media-gen` 单独管理凭据。
- 图片仅接受 base64 响应。视频只从同一网关下载 MP4，拒绝重定向和上游返回的第三方下载链接。
- **不自动重新提交生成任务，不自动降级或换通道**。视频查询遇到限流会等待后继续，优先遵循网关的 `Retry-After`。
- 有并发闸门（默认同时 2 个任务），超出直接报错。
- 错误只映射成本地固定文案，上游原文不外泄；`code` / `requestId` / `upstreamMs` 会照实回显，便于排查。

## 开发

```bash
npm run verify   # typecheck + 全部测试 + 真实 pi 加载器冒烟
```

测试全部使用假 `fetch` 与临时凭据文件，**不发起真实请求、不产生费用**。

设计文档见 [DESIGN.md](./DESIGN.md)。
