/**
 * index.js — peer top-level Session creation and cross-Session messaging.
 *
 * The host already ships two ways for one conversation to reach another, and
 * neither covers this case: Agent Teams members are *sub-sessions* addressed
 * through a subagent path, and `session_send_message` (upstream, Web-only,
 * disabled by default) relays to an existing session without ever creating one.
 *
 * This plugin fills the gap with two tools that stay on the host's own
 * ordinary-Session path, so a session it creates is indistinguishable from one
 * the user opened from the GUI: it appears in the sidebar, has its own cwd and
 * history, and receives input through `ctx.sessionController` exactly as a
 * GUI-submitted prompt does.
 *
 * Why `sessionController` rather than `ctx.agents.create` directly: the
 * controller also stamps the durable `session/created` event and the workspace
 * attach that make the new session a first-class sidebar entry. Creating the
 * Agent behind its back would produce a session the user cannot see.
 *
 * Both tools reach the registry through one toolset, so their schemas cost a
 * single catalog line until the model asks for the group by name.
 *
 * @module @logictan/dsh-cross-session
 */

import { brandString } from '@deepseek-ai/dsh-brand';
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';

/** Cordis plugin name; equals the patch row id in cordis.patch.yml. */
export const name = 'cross-session';

/** Services this plugin registers its toolset against and delivers through. */
export const inject = ['toolsets', 'sessionController'];

/**
 * Name the model passes to `get_tools`. Under the 200-char catalog limit so the
 * description is never ellipsized.
 */
export const TOOLSET_NAME = 'cross_session';

/**
 * Model-facing when-to-use line for the {@link TOOLSET_NAME} toolset.
 *
 * Names the jobs rather than the parameters — the argument surface arrives with
 * the schemas a turn later.
 */
export const TOOLSET_DESCRIPTION =
  'Start a separate top-level session of your own and hand work to it, or pass findings to '
  + 'another conversation; the two then talk back and forth as peers.';

/**
 * Rejection the caller can act on without parsing a display message.
 *
 * Only failures the *caller* introduced belong here. Host-side failures
 * (`session/not-found`, `session/writer-held`, …) propagate unchanged so their
 * own codes stay visible.
 */
export class CrossSessionError extends Error {
  /**
   * @param {string} message - actionable description.
   * @param {'CROSS_SESSION_SELF' | 'CROSS_SESSION_ARCHIVED'} code - stable classification.
   */
  constructor(message, code) {
    super(message);
    this.name = 'CrossSessionError';
    this.code = code;
  }
}

const OPEN = '<system-reminder>';
const CLOSE = '</system-reminder>';

/**
 * The calling Agent's own working directory, used when the model names none.
 *
 * @param {object} agent - exact live calling Agent.
 * @returns {string | undefined} the session's cwd, or undefined when unrecorded.
 */
function callerCwd(agent) {
  return agent.session.header.cwd;
}

/**
 * The workspace whose directory is `cwd`, so the new session file lands where
 * the sidebar can list it.
 *
 * `sessionController.create` only calls `workspace.attachSession` for the
 * workspace it is given, and that attach rejects a session whose header cwd
 * differs from the workspace path. A session created with a bare `cwd` is
 * therefore a real, fully working session that no sidebar group ever shows —
 * measured in the isolated profile, where such a session ran to completion and
 * stayed absent from `workspace.json`.
 *
 * @param {object} ctx - plugin context.
 * @param {string} cwd - resolved directory for the new session.
 * @returns {{workspaceId: string} | {cwd: string}} the request fields selecting that directory.
 */
function directorySelection(ctx, cwd) {
  const registry = ctx.get('workspaceRegistry');
  const workspace = registry?.list().find((candidate) => candidate.path === cwd);
  return workspace === undefined ? { cwd } : { workspaceId: workspace.id };
}

/**
 * One non-whitespace text block naming the sender, as `sessionController.prompt`
 * requires.
 *
 * Mirrors what the host's own subagent relay puts on the wire: a
 * `<system-reminder>` block that opens with the sender's identity, so the
 * receiving model reads who is talking to it instead of mistaking the relay for
 * the human at the keyboard. `context-envelope` wraps exactly these blocks on
 * the adapter boundary, which is why the tags must be present before the
 * message reaches the controller.
 *
 * @param {string} senderId - the calling session's id.
 * @param {string} text - caller-supplied message body.
 * @returns {readonly {type: 'text', text: string}[]} the prompt content list.
 */
function relayContent(senderId, text) {
  // A relayed body may itself quote the closing tag; escape it so the reminder
  // cannot be terminated early by its own payload.
  const body = text.replaceAll(CLOSE, '<\\/system-reminder>');
  return [{ type: 'text', text: `${OPEN}\nSession ${senderId} sent a message: ${body}\n${CLOSE}` }];
}

/**
 * Fresh identity for one prompt. The controller keys durable de-duplication on
 * it, so a retry that reuses an id would be swallowed as already accepted.
 *
 * @returns {import('@deepseek-ai/dsh-session').SessionId} a client-minted id.
 */
function mintRequestId() {
  return brandString(`cross-session-${crypto.randomUUID()}`);
}

/** @returns {object} the `session_create` tool definition. */
function sessionCreateTool(ctx) {
  return defineTool({
    name: 'session_create',
    description:
      'Create a new independent top-level session and give it a first task. '
      + 'The new session appears in the sidebar, works in its own directory (the caller\'s by default), '
      + 'has its own history, and runs until it is done — exactly like a session the user opened. '
      + 'Use it when the user asks one conversation to start another one. '
      + 'Returns the new session id; pass that id to session_send_message to talk to it later.',
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: 'The first instruction the new session starts working on.',
      },
      cwd: {
        type: 'string',
        description:
          'Absolute directory the new session works in. Omit to reuse the calling session\'s directory.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', required: true, description: 'Identity of the new session.' },
          cwd: { type: 'string', required: true, description: 'Directory the new session works in.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Created session ${value.session_id} in ${value.cwd}.` }],
    },
    async execute(args, exec) {
      const caller = exec.agent;
      if (caller === undefined) throw new Error('session_create requires a calling agent');
      if (args.task.trim().length === 0) throw new ToolArgsError(['task must contain non-whitespace text']);

      const cwd = args.cwd ?? callerCwd(caller);
      if (cwd === undefined) {
        throw new ToolArgsError([
          'cwd: this session recorded no working directory; pass cwd explicitly for the new session',
        ]);
      }

      const created = await ctx.sessionController.create(directorySelection(ctx, cwd));

      // The controller leaves the new Agent live, so the first instruction can
      // go straight in. `queue` matches how a human's message is delivered;
      // `steer` would ask a not-yet-started turn to change course. The task
      // carries the same sender envelope as a later relay, so the new session
      // knows which peer started it and can answer back to that id.
      await ctx.sessionController.prompt(
        {
          sessionId: created.sessionId,
          requestId: mintRequestId(),
          mode: 'queue',
          content: relayContent(caller.id, args.task),
        },
        exec.signal,
      );

      return { session_id: created.sessionId, cwd };
    },
  });
}

/** @returns {object} the `session_send_message` tool definition. */
function sessionSendMessageTool(ctx) {
  return defineTool({
    name: 'session_send_message',
    description:
      'Send a message to another session. The message arrives labelled with this session\'s id, so the '
      + 'target knows who is talking and can reply with the same tool. A running target reads it at its '
      + 'next turn boundary, an idle target starts a turn, and an inactive target is resumed first. '
      + 'Returns once the target accepted the message; it does not wait for a reply or report what the '
      + 'target did. Use it when the user asks one conversation to hand work or findings to another.',
    parameters: {
      session_id: {
        type: 'string',
        required: true,
        description: 'Identity of the target session.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'Message text to deliver.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true, description: 'True once the target accepted the message.' },
          session_id: { type: 'string', required: true, description: 'Target the message was delivered to.' },
        },
      },
      render: (_args, value) =>
        value.accepted
          ? [{ type: 'text', text: `Delivered to session ${value.session_id}.` }]
          : [{ type: 'text', text: `Session ${value.session_id} did not accept the message.` }],
    },
    async execute(args, exec) {
      const caller = exec.agent;
      if (caller === undefined) throw new Error('session_send_message requires a calling agent');
      if (args.message.trim().length === 0) throw new ToolArgsError(['message must contain non-whitespace text']);

      const target = brandString(args.session_id);
      if (target === caller.id) {
        throw new CrossSessionError('session_send_message requires a different session', 'CROSS_SESSION_SELF');
      }

      // An archived session is hidden from the sidebar and must not be woken
      // by a relay; the GUI refuses the same send for the same reason.
      const registry = ctx.get('workspaceRegistry');
      if (registry !== undefined && registry.archivedSessionIds.includes(target)) {
        throw new CrossSessionError(
          `session "${target}" is archived; unarchive it before sending a message`,
          'CROSS_SESSION_ARCHIVED',
        );
      }

      await ctx.sessionController.prompt(
        {
          sessionId: target,
          requestId: mintRequestId(),
          mode: 'queue',
          content: relayContent(caller.id, args.message),
        },
        exec.signal,
      );

      return { accepted: true, session_id: target };
    },
  });
}

/**
 * Mount the toolset holding both tools.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export function apply(ctx) {
  ctx.inject(['toolsets', 'sessionController'], (toolsCtx) => {
    // One registration for the pair rather than two global ones: the schemas
    // join a request only after the calling agent asks for this group by name,
    // and until then the whole capability costs a single catalog line.
    toolsCtx.toolsets.register({
      name: TOOLSET_NAME,
      description: TOOLSET_DESCRIPTION,
      tools: [sessionCreateTool(toolsCtx), sessionSendMessageTool(toolsCtx)],
    });
  });
}
