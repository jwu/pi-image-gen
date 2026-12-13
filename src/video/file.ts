import { randomUUID } from "node:crypto"
import { access, constants, link, lstat, mkdir, open, unlink } from "node:fs/promises"
import { dirname, extname, join, resolve, sep } from "node:path"
import type { ReadableStreamDefaultReader } from "node:stream/web"
import { ImageGenError } from "../util/errors.ts"

const MAX_BYTES = 512 * 1024 * 1024
const MP4_BRAND = /^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/

export async function prepareVideoPath(
  cwd: string,
  outputDir: string,
  outputPath?: string,
): Promise<string> {
  try {
    const raw = (outputPath ?? outputDir).trim()
    if (!raw) throw new ImageGenError("Video output path cannot be empty.")
    const target = resolve(cwd, raw)
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    const directory =
      outputPath === undefined || existing?.isDirectory() || raw.endsWith(sep) || !extname(target)
    if (!directory && extname(target).toLowerCase() !== ".mp4") {
      throw new ImageGenError("Video output must be a directory or an .mp4 file.")
    }
    if (!directory && existing) throw new ImageGenError("Video output already exists.")
    const path = directory ? join(target, `${randomUUID()}.mp4`) : target
    await mkdir(dirname(path), { recursive: true })
    await access(dirname(path), constants.W_OK | constants.X_OK)
    return path
  } catch (error) {
    if (error instanceof ImageGenError) throw error
    throw new ImageGenError("Cannot prepare the video output path.")
  }
}

export async function saveVideo(response: Response, path: string, signal: AbortSignal): Promise<number> {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`)
  let file: Awaited<ReturnType<typeof open>> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const cancel = () => {
    void reader?.cancel().catch(() => {})
  }
  try {
    reader = response.body?.getReader()
    signal.addEventListener("abort", cancel, { once: true })
    signal.throwIfAborted()
    if (!reader || !/^video\/mp4\s*(;|$)/i.test(response.headers.get("content-type") ?? "")) {
      throw new ImageGenError("Expected an MP4 video response.")
    }
    const length = response.headers.get("content-length")
    if (length !== null && !/^\d+$/.test(length)) throw new ImageGenError("Invalid video length.")
    const expected = length === null ? undefined : Number(length)
    const limitError = new ImageGenError("Video exceeds the 512 MiB limit.")
    if (expected !== undefined && expected > MAX_BYTES) throw limitError

    file = await open(temp, "wx", 0o600)
    const header = Buffer.alloc(16)
    let bytes = 0
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read().catch(() => {
        throw new ImageGenError("Video download failed.")
      })
      signal.throwIfAborted()
      if (done) break
      if (bytes + value.byteLength > MAX_BYTES) throw limitError
      if (expected !== undefined && bytes + value.byteLength > expected) {
        throw new ImageGenError("Invalid video length.")
      }
      if (bytes < header.length) {
        header.set(value.subarray(0, header.length - bytes), bytes)
        if (
          bytes + value.byteLength >= header.length &&
          (header.readUInt32BE() < header.length ||
            header.toString("latin1", 4, 8) !== "ftyp" ||
            !MP4_BRAND.test(header.toString("latin1", 8, 12)))
        ) {
          throw new ImageGenError("Invalid MP4 header.")
        }
      }
      await file.writeFile(value)
      bytes += value.byteLength
    }
    if (
      bytes < header.length || bytes < header.readUInt32BE() ||
      (expected !== undefined && bytes !== expected)
    ) {
      throw new ImageGenError("Incomplete video download.")
    }
    await file.close()
    signal.throwIfAborted()
    // link 原子创建目标，预检后出现的同名文件也不会被覆盖。
    await link(temp, path)
    return bytes
  } catch (error) {
    cancel()
    if (signal.aborted) throw new ImageGenError("Video download cancelled.")
    if (error instanceof ImageGenError) throw error
    throw new ImageGenError("Cannot save the video file.")
  } finally {
    signal.removeEventListener("abort", cancel)
    reader?.releaseLock()
    if (file) {
      await file.close().catch(() => {})
      await unlink(temp).catch(() => {})
    }
  }
}
