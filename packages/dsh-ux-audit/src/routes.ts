/**
 * The one route the report needs: read a run's report or one of its screenshots.
 *
 * Four gates, in order, because each one closes a hole the next cannot:
 *
 *  1. **Trust fence.** `connection.requestRejection(req)` decides whether this
 *     browser may talk to the host at all. Read per request, never captured:
 *     the fence is an optional service, and reading it fresh is what lets a host
 *     that composes none fail closed instead of taking the plugin down at load.
 *  2. **Method.** `GET` and `HEAD` only; anything else would be a write surface
 *     this route has no reason to expose.
 *  3. **Name whitelist.** `runId` must match the shape {@link newRunId}
 *     produces, and the file must be one of the two fixed names or a
 *     `shots/<name>.<jpg|png>`. Without this the route is a directory reader for
 *     any path under the audit root.
 *  4. **Resolved-path containment.** The whitelist alone still permits a
 *     symlink inside a run directory pointing outward, so the real path is
 *     checked to sit under the audit root before anything is read.
 *
 * The response carries a CSP that forbids script and every external origin: the
 * report is generated from page-controlled text, and the host's own API shares
 * this origin.
 *
 * @module @logictan/dsh-ux-audit/routes
 */
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { auditRoot } from './report.js'

/** Path prefix the browser half links to. */
export const ROUTE_PREFIX = '/api/dsh-ux-audit'

/** Run id shape: a 14-digit timestamp, a dash, and 8 hex characters. */
const RUN_ID_PATTERN = /^[0-9]{14}-[0-9a-f]{8}$/

/** The only file names a run directory may serve at its top level. */
const FIXED_FILES = new Set(['report.html', 'findings.json'])

/** A screenshot name inside `shots/`, with the two extensions we emit. */
const SHOT_PATTERN = /^[A-Za-z0-9._-]{1,120}\.(jpg|png)$/

/** Security headers every response carries. */
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} as const

/** What a route needs from the host, resolved per request. */
export interface RouteDeps {
  /** The trust fence, or undefined before the connection service is active. */
  readonly connection: () => { requestRejection(req: IncomingMessage): number | undefined } | undefined
}

/** One path inside a run directory, already validated. */
interface ResolvedTarget {
  readonly path: string
  readonly contentType: string
}

/**
 * Build the plugin's route list.
 *
 * @param deps - per-request service accessors.
 * @returns the routes to hand to `webServer.register`.
 */
export function makeRoutes(deps: RouteDeps): {
  kind: 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}[] {
  return [{
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      const fence = deps.connection()
      if (fence === undefined) {
        respond(res, 403, { error: 'forbidden' })
        return
      }
      const rejection = fence.requestRejection(req)
      if (rejection !== undefined) {
        respond(res, rejection, { error: rejection === 401 ? 'unauthorized' : 'forbidden' })
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD')
        respond(res, 405, { error: `method not allowed: ${req.method ?? ''}` })
        return
      }

      const target = await resolveTarget(req.url ?? '')
      if (target === undefined) {
        respond(res, 404, { error: 'not found' })
        return
      }

      let body: Buffer
      try {
        body = await readFile(target.path)
      } catch {
        // Never leak filesystem internals to the browser.
        respond(res, 404, { error: 'not found' })
        return
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': target.contentType,
        'content-length': body.byteLength,
      })
      res.end(req.method === 'HEAD' ? undefined : body)
    },
  }]
}

/**
 * Turn a request URL into one readable path, or undefined when it is not one.
 *
 * @param requestUrl - the request's URL as received.
 * @returns the resolved path and content type.
 */
async function resolveTarget(requestUrl: string): Promise<ResolvedTarget | undefined> {
  const pathname = new URL(requestUrl, 'http://dsh.invalid').pathname
  if (!pathname.startsWith(`${ROUTE_PREFIX}/`)) return undefined
  const rest = pathname.slice(ROUTE_PREFIX.length + 1)
  const segments = rest.split('/')
  const [runId, ...tail] = segments
  if (runId === undefined || !RUN_ID_PATTERN.test(runId)) return undefined

  let relative: string
  let contentType: string
  if (tail.length === 1 && tail[0] !== undefined && FIXED_FILES.has(tail[0])) {
    relative = join(runId, tail[0])
    contentType = tail[0] === 'report.html'
      ? 'text/html; charset=utf-8'
      : 'application/json; charset=utf-8'
  } else if (tail.length === 2 && tail[0] === 'shots' && tail[1] !== undefined && SHOT_PATTERN.test(tail[1])) {
    relative = join(runId, 'shots', tail[1])
    contentType = extname(tail[1]) === '.png' ? 'image/png' : 'image/jpeg'
  } else {
    return undefined
  }

  const root = auditRoot()
  const candidate = resolve(root, relative)
  if (candidate !== root && !candidate.startsWith(root + sep)) return undefined

  // A symlink inside the run directory can still point outside it; the real
  // path is the only answer that survives that.
  let real: string
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return undefined
    real = await realpath(candidate)
  } catch {
    return undefined
  }
  const realRoot = await realpath(root).catch(() => root)
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return undefined

  return { path: real, contentType }
}

/**
 * Write one JSON error with the security headers attached.
 *
 * @param res - the response.
 * @param status - HTTP status.
 * @param payload - JSON body.
 */
function respond(res: ServerResponse, status: number, payload: { error: string }): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.byteLength,
  })
  res.end(body)
}

/**
 * Build the preview URL a tool result hands the model.
 *
 * @param runId - the run to preview.
 * @returns the absolute path the Web UI serves it at.
 */
export function previewUrl(runId: string): string {
  return `${ROUTE_PREFIX}/${runId}/report.html`
}
