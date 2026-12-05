/**
 * Host half of `@logictan/dsh-ux-audit`.
 *
 * Three services are injected separately, each under its own `ctx.inject`, and
 * the reason is the same in all three cases: an unsatisfiable `inject` entry
 * drops the *whole* plugin silently, so a host that composes no webserver should
 * lose the report preview and keep the tools, and a host with no skill registry
 * should lose the skill and keep the tools. A single top-level `inject` would
 * take everything down together.
 *
 * Nothing here captures a service that may arrive later: `attachments` and `llm`
 * are read through the scoped context that owns the registration, and the
 * route's trust fence is read per request inside the handler.
 *
 * @module @logictan/dsh-ux-audit
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from './logictan.js'

import { BrowserSession } from './browser.js'
import { Config } from './config.js'
import { resolveConfig } from './config.js'
import type { UxAuditConfig, UxAuditConfigRefs } from './config.js'
import { makeRoutes } from './routes.js'
import { SKILL_CONTENT, SKILL_DESCRIPTION, SKILL_NAME } from './skill.js'
import { createTools, TOOLSET_DESCRIPTION, TOOLSET_GUIDANCE, TOOLSET_NAME } from './tools.js'

/** Cordis companion plugin name. Must equal this plugin's `cordis.patch.yml` row id. */
export const name = 'ux-audit'

export { Config }

/**
 * Attachments service surface this plugin uses.
 *
 * Declared structurally rather than imported as a class: the store is a service
 * the host may not compose, and only one method is used.
 */
interface AttachmentsLike {
  saveImage(input: SaveImageAttachment): Promise<{
    attachmentId: string
    mediaType: string
    bytes: number
    width: number
    height: number
  }>
}

/** The llm surface this plugin uses: route modality lookup only. */
interface LlmLike {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ inputModalities?: readonly string[] }>
}

/**
 * Host plugin body.
 *
 * @param ctx - the plugin's context.
 * @param config - resolved plugin configuration.
 */
export function apply(ctx: Context, refs: UxAuditConfigRefs): void {
  // Every volatile field arrives as `{ get() }`; snapshot it fresh per use so a
  // settings edit takes effect without a remount.
  const config = (): UxAuditConfig => resolveConfig(refs)
  const session = new BrowserSession(config, ctx.logger)
  ctx.effect(() => () => {
    void session.dispose()
  }, 'ux-audit: browser session')

  ctx.inject(['toolsets', 'attachments', 'llm'], (toolsCtx) => {
    const toolsets = toolsCtx.toolsets
    const attachments = toolsCtx.get('attachments') as AttachmentsLike | undefined
    const llm = toolsCtx.get('llm') as LlmLike | undefined
    if (attachments === undefined || llm === undefined) return

    const tools = createTools({
      session,
      config,
      attachments,
      llm,
      logger: toolsCtx.logger,
    })
    toolsCtx.effect(
      () =>
        toolsets.register({
          name: TOOLSET_NAME,
          description: TOOLSET_DESCRIPTION,
          guidance: TOOLSET_GUIDANCE,
          tools,
        }),
      'ux-audit: toolset',
    )
    toolsCtx.logger.info(`ux-audit: toolset ${TOOLSET_NAME} holds ${tools.length} ux_* tools`)
  })

  // `source` is required and not defaulted by the registry: `register()` fills in
  // `invocation` and `provider`, while `get()` validates `source` as a string.
  // Omitting it registers a catalog entry whose body cannot be loaded
  // (`TypeError: loaded skill "ux-critic" source must be a string`).
  ctx.inject(['skills'], (skillCtx) => {
    skillCtx.effect(
      () =>
        skillCtx.skills.register({
          name: SKILL_NAME,
          description: SKILL_DESCRIPTION,
          content: SKILL_CONTENT,
          source: 'runtime',
        }),
      'ux-audit: ux-critic skill',
    )
  })

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const routes = makeRoutes({
        connection: () => webCtx.get('connection') as HostConnectionHandle | undefined,
      })
      const disposers = routes.map((route) => webCtx.webServer.register(route))
      return () => {
        for (const dispose of disposers) dispose()
      }
    }, 'ux-audit: report route')
  })
}
