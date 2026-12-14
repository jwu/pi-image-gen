import { ImageGenError } from "../util/errors.ts"
import { parseImageResponse } from "./response.ts"
import type { GenerateInput } from "./types.ts"

export async function readOpenAiImageStream(
  response: Response,
  maxBytes: number,
  onPartialImage: GenerateInput["onPartialImage"],
): Promise<unknown> {
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") || !response.body) {
    throw new ImageGenError("The upstream did not return an image event stream.")
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const data: string[] = []
  const lineParts: string[] = []
  const images: Array<{ b64_json: string }> = []
  let usage: unknown
  let total = 0
  let partials = 0
  let finished = false

  function consumeEvent() {
    if (data.length === 0) return
    const value = data.join("\n")
    data.length = 0
    if (value === "[DONE]") {
      finished = true
      return
    }
    let event: Record<string, unknown>
    try {
      event = JSON.parse(value)
    } catch {
      throw new ImageGenError("The upstream returned an invalid image stream event.")
    }
    if (!event || typeof event !== "object") throw new ImageGenError("Invalid image stream event.")
    if (event.type === "error" || event.error) throw new ImageGenError("The upstream image stream failed.")
    if (event.type === "image_generation.completed" || event.type === "image_edit.completed") {
      if (typeof event.b64_json !== "string") throw new ImageGenError("The image stream returned no final image data.")
      images.push({ b64_json: event.b64_json })
      usage = event.usage ?? usage
    } else if ((event.type === "image_generation.partial_image" || event.type === "image_edit.partial_image") && onPartialImage) {
      partials++
      const [image] = parseImageResponse({ data: [{ b64_json: event.b64_json }] })
      if (image) onPartialImage({ index: partials, image: image.bytes })
    }
  }

  function consumeLine(line: string) {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line
    if (!normalized) consumeEvent()
    else if (normalized.startsWith("data:")) data.push(normalized.slice(5).trimStart())
  }

  function pushText(text: string) {
    const lines = text.split("\n")
    if (lines.length > 1) {
      consumeLine(lineParts.join("") + lines[0])
      lineParts.length = 0
      for (const line of lines.slice(1, -1)) {
        if (finished) break
        consumeLine(line)
      }
    }
    const tail = lines.at(-1)
    if (tail) lineParts.push(tail)
  }

  try {
    while (!finished) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new ImageGenError("The upstream image stream was too large.")
      }
      pushText(decoder.decode(value, { stream: true }))
    }
    if (!finished) {
      pushText(decoder.decode())
      consumeLine(lineParts.join(""))
      consumeEvent()
    }
    return { data: images, usage }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
