/**
 * Screenshot capture with the host's image budgets as hard limits.
 *
 * Two limits decide every number in this module, and both are the host's, not
 * ours:
 *
 *  - `maxImageDimension` (8192 px per side) rejects an attachment outright.
 *  - `normalizedImageMaxPixels` (2048² = 4,194,304 px) is the *stored* budget:
 *    an image above it is re-encoded by the attachment store's `sharp`
 *    pipeline, which silently blurs a long page into an unreadable strip. A
 *    page 5406 px tall at scale 0.75 is 4,379,400 px — measured, so this is a
 *    real page, not a pathological one.
 *
 * Splitting on height alone (the obvious `scrollHeight > 8192` rule) passes the
 * first limit and fails the second, so both are computed here and the tighter
 * one wins.
 *
 * Downscaling happens in CDP (`Page.captureScreenshot` with `clip.scale`), so
 * no image library is needed to keep a screenshot inside the budget.
 *
 * @module @logictan/dsh-ux-audit/shots
 */
import type { CDPSession, Page } from 'playwright-core'

/** Host `maxImageDimension`: a longer side is refused at admission. */
export const HOST_MAX_EDGE = 8192

/** Host `normalizedImageMaxPixels`: above this the store re-encodes and blurs. */
export const HOST_MAX_PIXELS = 2048 * 2048

/** Images one tool result may inline; the host caps a message at 20. */
export const MAX_INLINE_IMAGES = 4

/** A screenshot as the attachment store receives it. */
export interface Shot {
  readonly data: Buffer
  readonly mediaType: 'image/jpeg' | 'image/png'
  readonly width: number
  readonly height: number
  /** 1-based segment number and its source band, present only when split. */
  readonly segment?: { readonly index: number; readonly total: number; readonly top: number }
}

/** Where one segment of a split full-page capture starts and ends. */
export interface SegmentPlan {
  readonly top: number
  readonly height: number
}

/**
 * Compute the capture scale for one viewport.
 *
 * Never upscales: a 390×844 phone screenshot already fits the budget, and
 * blowing it up to a fixed 1280 long edge would cost tokens for no detail.
 *
 * @param width - viewport width in CSS pixels.
 * @param height - viewport height in CSS pixels.
 * @param targetLongEdge - desired long edge; a smaller source keeps scale 1.
 * @param explicit - a caller-supplied scale, which always wins.
 * @returns the multiplier to hand to CDP.
 */
export function computeScale(
  width: number,
  height: number,
  targetLongEdge: number,
  explicit?: number,
): number {
  if (explicit !== undefined) return clampScale(explicit)
  const longEdge = Math.max(width, height)
  if (longEdge <= targetLongEdge) return 1
  return clampScale(targetLongEdge / longEdge)
}

/**
 * Keep a scale inside the range CDP accepts.
 *
 * @param scale - the requested multiplier.
 * @returns the multiplier clamped to (0, 1].
 */
function clampScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1
  return Math.min(1, scale)
}

/**
 * Split a full page into bands that satisfy both host budgets at one scale.
 *
 * @param pageWidth - full document width in CSS pixels.
 * @param pageHeight - full document height in CSS pixels.
 * @param scale - capture multiplier.
 * @returns the bands, top to bottom; a page that fits returns one.
 */
export function planFullPageSegments(
  pageWidth: number,
  pageHeight: number,
  scale: number,
): SegmentPlan[] {
  const scaledWidth = Math.max(1, Math.round(pageWidth * scale))
  const byPixels = Math.max(1, Math.floor(HOST_MAX_PIXELS / scaledWidth))
  const byEdge = Math.max(1, Math.floor(HOST_MAX_EDGE / scale))
  const bandHeight = Math.max(1, Math.min(byPixels, byEdge))
  if (pageHeight <= bandHeight) return [{ top: 0, height: Math.max(1, pageHeight) }]

  const bands: SegmentPlan[] = []
  for (let top = 0; top < pageHeight; top += bandHeight) {
    bands.push({ top, height: Math.min(bandHeight, pageHeight - top) })
  }
  return bands
}

/** What one capture call may ask for. */
export interface CaptureOptions {
  readonly fullPage?: boolean
  readonly clip?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly scale?: number
  readonly format?: 'jpeg' | 'png'
  readonly targetLongEdge: number
}

/** One capture call's result: the shots plus the geometry they were taken at. */
export interface CaptureResult {
  readonly shots: readonly Shot[]
  readonly pageWidth: number
  readonly pageHeight: number
  readonly scale: number
  readonly split: boolean
}

/**
 * Capture a page, splitting a full-page shot when a host budget demands it.
 *
 * @param page - the live page.
 * @param options - what to capture and at which budget.
 * @returns the shots in reading order plus the geometry used.
 */
export async function capture(page: Page, options: CaptureOptions): Promise<CaptureResult> {
  const size = await page.evaluate(() => ({
    width: Math.max(document.documentElement.scrollWidth, document.documentElement.clientWidth),
    height: Math.max(document.documentElement.scrollHeight, document.documentElement.clientHeight),
  }))
  const format = options.format ?? 'jpeg'
  const mediaType = format === 'png' ? 'image/png' : 'image/jpeg'

  if (options.clip !== undefined) {
    const scale = computeScale(
      options.clip.width,
      options.clip.height,
      options.targetLongEdge,
      options.scale,
    )
    const shot = await captureBand(page, options.clip, scale, format, mediaType)
    return { shots: [shot], pageWidth: size.width, pageHeight: size.height, scale, split: false }
  }

  const width = options.fullPage === true ? size.width : page.viewportSize()?.width ?? size.width
  const height = options.fullPage === true ? size.height : page.viewportSize()?.height ?? size.height
  const scale = computeScale(width, height, options.targetLongEdge, options.scale)

  if (options.fullPage !== true) {
    const shot = await captureBand(page, { x: 0, y: 0, width, height }, scale, format, mediaType)
    return { shots: [shot], pageWidth: size.width, pageHeight: size.height, scale, split: false }
  }

  const bands = planFullPageSegments(size.width, size.height, scale)
  const shots: Shot[] = []
  for (const [index, band] of bands.entries()) {
    const clip = { x: 0, y: band.top, width: size.width, height: band.height }
    const shot = await captureBand(page, clip, scale, format, mediaType)
    shots.push(
      bands.length === 1
        ? shot
        : { ...shot, segment: { index: index + 1, total: bands.length, top: band.top } },
    )
  }
  return { shots, pageWidth: size.width, pageHeight: size.height, scale, split: bands.length > 1 }
}

/**
 * Capture one band through CDP, which is the only path that scales on capture.
 *
 * @param page - the live page.
 * @param clip - band rectangle in CSS pixels.
 * @param scale - capture multiplier.
 * @param format - encoder to use.
 * @param mediaType - the attachment media type matching `format`.
 * @returns the encoded shot.
 */
async function captureBand(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
  scale: number,
  format: 'jpeg' | 'png',
  mediaType: 'image/jpeg' | 'image/png',
): Promise<Shot> {
  const session: CDPSession = await page.context().newCDPSession(page)
  try {
    const reply = await session.send('Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? { quality: 85 } : {}),
      clip: { ...clip, scale },
      captureBeyondViewport: true,
    })
    const data = Buffer.from(reply.data, 'base64')
    const size = readEncodedSize(data)
    return { data, mediaType, width: size.width, height: size.height }
  } finally {
    await session.detach().catch(() => {})
  }
}

/**
 * Read a JPEG or PNG's pixel dimensions from its header.
 *
 * The CDP reply carries base64 but no geometry, and the scale factor does not
 * round-trip exactly (`1440 × 0.889` is 1280.16), so the encoded bytes are the
 * only truthful source for the returned metadata.
 *
 * @param data - encoded image bytes.
 * @returns the encoded width and height, or zeros when the header is unknown.
 */
export function readEncodedSize(data: Buffer): { width: number; height: number } {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }
  for (let offset = 2; offset + 9 < data.length;) {
    if (data[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = data[offset + 1]
    if (marker === undefined) break
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) }
    }
    const length = data.readUInt16BE(offset + 2)
    offset += 2 + length
  }
  return { width: 0, height: 0 }
}
