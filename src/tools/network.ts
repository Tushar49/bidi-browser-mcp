import type { EventRecord, JsonSchema } from '../types.js';
import { COMMON_PARAMS, defineTool, requireAction } from './base-tool.js';
import { ActionableError } from '../utils/errors.js';
import { NETWORK_SUBSCRIBED_EVENTS } from '../connection/event-pipeline.js';
import { ok } from '../utils/result.js';
import { abortableSleep, throwIfAborted } from '../utils/abort.js';
import { sanitizeNetworkUrl } from '../connection/network-projection.js';

const ACTIONS = ['wait'] as const;

const INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description: 'wait: wait for a request or response matching filters',
    },
    until: {
      type: 'string',
      enum: ['request', 'response'],
      description: 'Which network event to wait for. Default response.',
    },
    method: {
      type: 'string',
      description: 'HTTP method filter, e.g. POST.',
    },
    urlPattern: {
      type: 'string',
      description: 'Case-insensitive substring match on projected origin+path. Raw query/userinfo matching requires BIDI_ALLOW_SENSITIVE_OUTPUT=1.',
    },
    timeout: {
      type: 'number',
      description: 'Deadline in milliseconds. Default 10000, capped at 30000.',
    },
    context: COMMON_PARAMS.context,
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

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 100;

interface NetworkSummary {
  readonly event: 'request' | 'response' | 'error';
  readonly method: string | null;
  /** Always projected for public output. */
  readonly url: string | null;
  readonly status: number | null;
  /** Projected by default; bounded raw URL only under the sensitive gate. */
  readonly matchUrl: string | null;
}

/** Classify from the event method; raw error text is never required or exposed. */
function summarize(record: EventRecord, allowSensitiveOutput: boolean): NetworkSummary | null {
  const event =
    record.method === 'network.beforeRequestSent'
      ? 'request'
      : record.method === 'network.responseStarted' || record.method === 'network.responseCompleted'
        ? 'response'
        : record.method === 'network.fetchError'
          ? 'error'
          : null;
  if (event === null) {
    return null;
  }
  const request = asObject(record.params.request);
  const response = asObject(record.params.response);
  const rawUrl = response?.url ?? request?.url ?? record.params.url;
  const url = sanitizeNetworkUrl(rawUrl);
  return {
    event,
    method: typeof request?.method === 'string' ? request.method : null,
    url,
    status: typeof response?.status === 'number' ? response.status : null,
    matchUrl: allowSensitiveOutput && typeof rawUrl === 'string' ? rawUrl : url,
  };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export const networkTool = defineTool({
  name: 'network',
  title: 'Network',
  description:
    'Read-only network waits with projected metadata only: origin+path URL, method, status, and event kind. No bodies, headers, cookies, raw errors, or interception. Requires BIDI_ENABLE_NETWORK. Raw URL matching separately requires BIDI_ALLOW_SENSITIVE_OUTPUT; wait output stays projected.',
  toolset: 'network',
  actions: ACTIONS,
  inputSchema: INPUT_SCHEMA,
  outputSchema: OUTPUT_SCHEMA,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    requireAction(args, 'network', ACTIONS);
    const session = ctx.session;
    const runtime = session?.runtime;
    if (session === undefined || runtime === undefined) {
      throw new ActionableError('CONNECTION_FAILED', 'No live browser session.', {
        fix: 'Call browser.connect first.',
      });
    }
    if (!ctx.config.enableNetwork) {
      // Visible tool, actionable failure (same shape as the script gate).
      throw new ActionableError(
        'UNSUPPORTED',
        'network waits are opt-in: set BIDI_ENABLE_NETWORK=1.',
        {
          fix: 'Add BIDI_ENABLE_NETWORK=1 to the server environment and reconnect.',
        }
      );
    }

    const until = args.until === 'request' ? 'request' : 'response';
    const methodFilter = typeof args.method === 'string' ? args.method.toLowerCase() : undefined;
    const urlFilter = typeof args.urlPattern === 'string' ? args.urlPattern.toLowerCase() : undefined;
    const timeout =
      typeof args.timeout === 'number' && args.timeout > 0
        ? Math.min(args.timeout, MAX_TIMEOUT_MS)
        : DEFAULT_TIMEOUT_MS;

    const context = await runtime.contexts.ensureContext(
      typeof args.context === 'string' ? args.context : undefined
    );

    // One additive subscription (decisions §5). First-ever call subscribes;
    // waits match everything buffered since that point, so the common
    // "trigger, then wait" flow still finds the completed exchange.
    await runtime.events.addSubscription(NETWORK_SUBSCRIBED_EVENTS, {
      signal: ctx.signal,
      mutation: true,
    });

    const started = Date.now();
    for (;;) {
      throwIfAborted(ctx.signal, { method: 'network.wait' });
      const records = runtime.events.events({ methods: [...NETWORK_SUBSCRIBED_EVENTS] });
      for (const record of records) {
        const summary = summarize(record, ctx.config.allowSensitiveOutput);
        if (summary === null) continue;
        if (summary.event !== until && !(until === 'response' && summary.event === 'error')) continue;
        if (methodFilter !== undefined && (summary.method ?? '').toLowerCase() !== methodFilter) continue;
        if (urlFilter !== undefined && !(summary.matchUrl ?? '').toLowerCase().includes(urlFilter)) continue;
        if (context !== undefined && record.params.context !== context) continue;

        const { matchUrl: _matchUrl, ...publicSummary } = summary;
        return ok('wait', {
          waitedMs: Date.now() - started,
          ...publicSummary,
          source: record.method,
        });
      }

      if (Date.now() - started >= timeout) {
        throw new ActionableError('TIMEOUT', `network.wait found no matching ${until} within ${timeout}ms.`, {
          fix: 'Widen method/urlPattern. The first ever wait subscribes to network events — traffic from before that point is invisible.',
          details: { until, waitedMs: Date.now() - started, buffered: records.length },
        });
      }
      await abortableSleep(POLL_INTERVAL_MS, ctx.signal);
    }
  },
});
