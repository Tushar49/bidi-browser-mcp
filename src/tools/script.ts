import type { JsonSchema } from '../types.js';
import { COMMON_PARAMS, defineTool, requireAction } from './base-tool.js';
import { ActionableError, shouldPreserveLifecycleError, toContextError } from '../utils/errors.js';
import { abortableSleep, throwIfAborted } from '../utils/abort.js';
import { unwrapBiDiValue } from '../utils/bidi-value.js';
import { ok } from '../utils/result.js';
import {
  conditionFunctionDeclaration,
  isConditionResultTruthy,
  parseWaitCondition,
} from './script-conditions.js';

const ACTIONS = ['evaluate', 'waitFor'] as const;

const INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description:
        'evaluate: run gated JavaScript; waitFor: poll a constrained selector/text/URL condition or a gated expression',
    },
    expression: {
      type: 'string',
      minLength: 1,
      description:
        'JavaScript source for evaluate or waitFor. Always requires BIDI_ALLOW_SCRIPT_EVAL=1.',
    },
    selector: {
      type: 'string',
      minLength: 1,
      description: 'CSS selector for an ungated waitFor condition.',
    },
    text: {
      type: 'string',
      minLength: 1,
      description: 'Text substring for an ungated waitFor condition; only a boolean is returned.',
    },
    urlPattern: {
      type: 'string',
      minLength: 1,
      description: 'Case-sensitive URL substring for an ungated waitFor condition.',
    },
    state: {
      type: 'string',
      enum: ['attached', 'visible', 'hidden'],
      description: 'Selector state. Default visible; requires selector.',
    },
    present: {
      type: 'boolean',
      description: 'Whether text must be present. Default true; requires text.',
    },
    context: COMMON_PARAMS.context,
    timeout: {
      type: 'number',
      description: 'waitFor deadline in milliseconds. Default 10000, capped at 120000.',
    },
  },
  required: ['action'],
  additionalProperties: false,
  oneOf: [
    {
      properties: { action: { const: 'evaluate' } },
      required: ['action', 'expression'],
      not: {
        anyOf: [
          { required: ['selector'] },
          { required: ['text'] },
          { required: ['urlPattern'] },
        ],
      },
    },
    {
      properties: { action: { const: 'waitFor' } },
      required: ['action', 'expression'],
      not: {
        anyOf: [
          { required: ['selector'] },
          { required: ['text'] },
          { required: ['urlPattern'] },
        ],
      },
    },
    {
      properties: { action: { const: 'waitFor' } },
      required: ['action', 'selector'],
      not: {
        anyOf: [
          { required: ['expression'] },
          { required: ['text'] },
          { required: ['urlPattern'] },
        ],
      },
    },
    {
      properties: { action: { const: 'waitFor' } },
      required: ['action', 'text'],
      not: {
        anyOf: [
          { required: ['expression'] },
          { required: ['selector'] },
          { required: ['urlPattern'] },
        ],
      },
    },
    {
      properties: { action: { const: 'waitFor' } },
      required: ['action', 'urlPattern'],
      not: {
        anyOf: [
          { required: ['expression'] },
          { required: ['selector'] },
          { required: ['text'] },
        ],
      },
    },
  ],
  allOf: [
    {
      if: { required: ['state'] },
      then: { required: ['selector'] },
    },
    {
      if: { required: ['present'] },
      then: { required: ['text'] },
    },
  ],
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

/** waitFor polls with short per-call scripts (decisions §5). */
const WAIT_POLL_INTERVAL_MS = 250;
const WAIT_MAX_MS = 120_000;

export const scriptTool = defineTool({
  name: 'script',
  title: 'Script',
  description:
    'Run gated JavaScript, or wait for constrained selector/text/URL conditions without the script gate. Arbitrary waitFor expressions require BIDI_ALLOW_SCRIPT_EVAL. Tool-internal scripts used by other tools need no flag.',
  toolset: 'core',
  actions: ACTIONS,
  inputSchema: INPUT_SCHEMA,
  outputSchema: OUTPUT_SCHEMA,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    const action = requireAction(args, 'script', ACTIONS);
    const session = ctx.session;
    const runtime = session?.runtime;
    if (session === undefined || runtime === undefined) {
      throw new ActionableError('CONNECTION_FAILED', 'No live browser session.', {
        fix: 'Call browser.connect first.',
      });
    }

    const expression = typeof args.expression === 'string' ? args.expression : undefined;
    if (action === 'evaluate' && (expression === undefined || expression.trim() === '')) {
      throw new ActionableError('INVALID_ARGUMENT', 'script.evaluate requires expression.', {
        fix: 'Pass the JavaScript source as expression.',
      });
    }

    const condition = action === 'waitFor' ? parseWaitCondition(args) : undefined;
    const needsScriptGate =
      action === 'evaluate' || (action === 'waitFor' && condition?.kind === 'expression');
    if (needsScriptGate && !ctx.config.allowScriptEval) {
      // Reject before context resolution or any other BiDi command: a boolean
      // result does not make arbitrary credential-reading JavaScript safe.
      throw new ActionableError(
        'UNSUPPORTED',
        `script.${action} with arbitrary JavaScript is gated by BIDI_ALLOW_SCRIPT_EVAL.`,
        {
          fix: 'Set BIDI_ALLOW_SCRIPT_EVAL=1, or use a selector, text, or urlPattern waitFor condition.',
        }
      );
    }

    const context = await runtime.contexts.ensureContext(
      typeof args.context === 'string' ? args.context : undefined
    );

    if (action === 'evaluate') {
      const result = await session.request('script.evaluate', {
        expression,
        awaitPromise: true,
        target: { context },
      }, { signal: ctx.signal, mutation: true });
      const value = unwrapBiDiValue(result.result);
      return ok(action, { context, value });
    }

    if (condition === undefined) {
      throw new ActionableError('INTERNAL_ERROR', 'script.waitFor condition was not parsed.');
    }

    // waitFor: poll the condition with short calls so no single command
    // outlives the client timeout (decisions §5).
    const deadline =
      typeof args.timeout === 'number' && args.timeout > 0
        ? Math.min(args.timeout, WAIT_MAX_MS)
        : 10_000;
    const started = Date.now();
    let last: unknown = null;
    for (;;) {
      throwIfAborted(ctx.signal, { method: 'script.callFunction' });
      let result: Record<string, unknown>;
      try {
        result = await session.request('script.callFunction', {
          functionDeclaration: conditionFunctionDeclaration(condition),
          awaitPromise: true,
          target: { context },
        }, {
          signal: ctx.signal,
          mutation: condition.kind === 'expression',
        });
      } catch (error) {
        if (shouldPreserveLifecycleError(error)) {
          throw error;
        }
        // A condition that cannot even run (syntax error) is permanent —
        // surface it instead of polling a falsy deadline.
        const cause = toContextError(error);
        throw new ActionableError(
          'SCRIPT_ERROR',
          `script.waitFor condition failed to run: ${cause.message}`,
          {
            fix: 'Fix the expression; it must be valid JavaScript in the page context.',
            cause,
            details: { method: 'script.callFunction', ...(cause.details ?? {}) },
          }
        );
      }
      const raw = result.result;
      if (raw === undefined) {
        // A broken functionDeclaration (syntax error) resolves with no result
        // at all — permanent, so surface it instead of polling a deadline.
        throw new ActionableError(
          'SCRIPT_ERROR',
          'script.waitFor condition failed to run (the browser returned no result).',
          {
            fix: 'Fix the expression; it must be valid JavaScript in the page context.',
          }
        );
      }
      if (raw !== null && typeof raw === 'object' && (raw as Record<string, unknown>).type === 'exception') {
        const details = (raw as Record<string, unknown>).exceptionDetails as
          | Record<string, unknown>
          | undefined;
        const exception = details?.exception as Record<string, unknown> | undefined;
        const text = exception?.value ?? details?.text ?? 'condition threw';
        throw new ActionableError('SCRIPT_ERROR', `script.waitFor condition threw: ${String(text)}`, {
          fix: 'Fix the expression; it must be valid JavaScript in the page context.',
        });
      }
      const value = unwrapBiDiValue(raw);
      if (value !== null && typeof value === 'object' && '__error' in value) {
        throw new ActionableError('SCRIPT_ERROR', `script.waitFor condition threw: ${String(value.__error)}`, {
          fix: 'Fix the expression; it must be valid JavaScript in the page context.',
        });
      }
      if (!isConditionResultTruthy(raw)) {
        last = value;
      } else {
        return ok(action, {
          context,
          value: condition.kind === 'expression' ? value : true,
          waitedMs: Date.now() - started,
        });
      }
      if (Date.now() - started >= deadline) {
        throw new ActionableError('TIMEOUT', `script.waitFor condition stayed falsy for ${deadline}ms.`, {
          fix: 'Raise timeout, or check the expression against the page state.',
          details: { last, waitedMs: Date.now() - started },
        });
      }
      await abortableSleep(WAIT_POLL_INTERVAL_MS, ctx.signal);
    }
  },
});

