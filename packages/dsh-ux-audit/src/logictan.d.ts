/**
 * Ambient declarations for the one dependency that ships no types.
 *
 * `@logictan/dsh-tool-toolsets` is plain `.mjs` with no `.d.ts`, and its
 * `toolsets` service reaches `Context` through a cordis module augmentation the
 * package never declares. Declaring the slice used here is cheaper and more
 * honest than a `@ts-expect-error`: it names exactly the surface this plugin
 * depends on, so a change upstream shows up as a type error here.
 *
 * This file must stay a module (hence the `export {}`): a `.d.ts` with no
 * top-level export is a global script, and inside one `declare module 'x'`
 * *defines* an ambient module that shadows the real one — which silently strips
 * `inject`, `effect` and every other mixed-in member from `Context`.
 *
 * @module @logictan/dsh-ux-audit/logictan
 */
export {}

declare module '@logictan/dsh-tool-toolsets' {
  import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

  /** One named group of tools a model loads on demand. */
  export interface Toolset {
    readonly name: string
    readonly description: string
    readonly guidance?: string
    readonly tools: readonly ToolDefinition[]
  }

  /** The `ctx.toolsets` service. */
  export interface ToolsetsService {
    register(toolset: Toolset): () => void
    list(): readonly Toolset[]
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolsets: import('@logictan/dsh-tool-toolsets').ToolsetsService
  }
}
