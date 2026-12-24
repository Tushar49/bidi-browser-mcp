import type { JsonSchema } from '../types.js';
import { defineTool, requireAction } from './base-tool.js';
import { ActionableError } from '../utils/errors.js';
import { redactProfilePath, redactStatusProfile } from '../utils/redact.js';
import { ok } from '../utils/result.js';

const ACTIONS = ['status', 'profiles', 'version', 'connect', 'disconnect'] as const;

const INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description:
        'status: connection state; profiles: discovery candidates (id, family, port, reachability, whether a new session is connectable, and whether this server owns the live reusable session); version: server + browser; connect: attach or reuse the same target; disconnect: end session',
    },
    target: {
      type: 'string',
      description:
        "connect: which browser to attach to — candidate id from browser.profiles ('f-9444', 'c-9222'), a port ('9444'), an exact ws endpoint, or a profile/user-data path (the redacted '~\\…' form works). Omit for ordered auto-connect. Switching ends the current session first (tabs stay open).",
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    data: { type: ['object', 'null'] },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        fix: { type: 'string' },
        details: { type: 'object' },
      },
      required: ['code', 'message'],
    },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'action'],
  additionalProperties: false,
};

export const browserTool = defineTool({
  name: 'browser',
  title: 'Browser session',
  description:
    'Inspect and control the single BiDi session. This never launches, closes, or mutates the user’s browser. connect accepts a target (candidate id, port, endpoint, or profile path). In profiles, connectable means a new session can be established; live means this server owns the current session and connect can reuse it, so a live Firefox candidate normally has connectable:false. Chromium is never WS-probed by listing because attaching may require user approval.',
  toolset: 'core',
  actions: ACTIONS,
  inputSchema: INPUT_SCHEMA,
  outputSchema: OUTPUT_SCHEMA,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    const action = requireAction(args, 'browser', ACTIONS);
    const session = ctx.session;

    if (session === undefined) {
      throw new ActionableError(
        'INTERNAL_ERROR',
        'No session manager is attached to this server context.',
        { fix: 'Rebuild the server, then restart the MCP client.' }
      );
    }

    switch (action) {
      case 'status':
        return ok(action, redactStatusProfile(await session.status()));
      case 'profiles':
        return ok(action, {
          // Profile paths embed the OS username; redact before the tool answer.
          candidates: (await session.profiles()).map((candidate) => ({
            ...candidate,
            ...(candidate.profilePath === undefined
              ? {}
              : { profilePath: redactProfilePath(candidate.profilePath) }),
          })),
        });
      case 'version':
        return ok(action, await session.version());
      case 'connect': {
        const target = typeof args.target === 'string' ? args.target : undefined;
        return ok(action, redactStatusProfile(await session.connectTo(target)));
      }
      case 'disconnect':
        await session.disconnect();
        return ok(action, { connected: false });
      default:
        throw new ActionableError('INVALID_ACTION', `Unknown browser action: ${action}.`);
    }
  },
});
