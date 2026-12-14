import type { OutputFormat } from "../channels/types.ts"
import { ImageGenError } from "./errors.ts"
import { detectImageMime } from "./image.ts"

/** Reject opaque guidance layers locally before submitting an edit. */
export async function validateEditLayer(bytes: Uint8Array, kind: "mask" | "markup") {
  try {
    const { default: sharp } = await import("sharp")
    const layer = sharp(bytes, { limitInputPixels: 64 * 1024 * 1024 })
    if ((await layer.metadata()).hasAlpha) {
      const { data } = await layer.extractChannel("alpha").raw().toBuffer({ resolveWithObject: true })
      if (data.includes(0)) return
    }
  } catch {
    throw new ImageGenError(`Could not decode the ${kind} PNG.`)
  }
  throw new ImageGenError(`The ${kind} PNG must contain fully transparent pixels.`)
}

/** Leave provider bytes unchanged by default. */
export async function encodeImage(bytes: Uint8Array, format: OutputFormat, compression?: number): Promise<Uint8Array> {
  if (compression === undefined && detectImageMime(bytes) === `image/${format}`) return bytes
  try {
    const { default: sharp } = await import("sharp")
    const image = sharp(bytes, { limitInputPixels: 64 * 1024 * 1024 }).rotate()
    // The Images API calls this compression but 100 is its highest quality setting.
    const quality = Math.max(1, compression ?? 100)
    switch (format) {
      case "png": return await image.png().toBuffer()
      case "jpeg": return await image.flatten({ background: "white" }).jpeg({ quality }).toBuffer()
      case "webp": return await image.webp({ quality }).toBuffer()
    }
  } catch {
    throw new ImageGenError(`Local ${format} encoding failed.`)
  }
}
