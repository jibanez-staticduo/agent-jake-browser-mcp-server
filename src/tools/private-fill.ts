import { z } from 'zod';
import { resolveSecret, type SecretAliases } from '../secret-source.js';
import type { Context, Tool } from '../types.js';
import { createTool, errorResult, textResult } from './types.js';

export const PRIVATE_FILL = 'browser_fill_secret';
export const PRIVATE_SUBMIT = 'browser_submit_secret';
export const isPrivateTool = (name: string) => name === PRIVATE_FILL || name === PRIVATE_SUBMIT;
const preparationTicket = z.uuid();

export function createPrivateFillTools(aliases: SecretAliases): Tool[] {
  if (!aliases.size) return [];
  const alias = z.enum([...aliases.keys()]).describe('An operator-provisioned alias, as listed in this schema.');
  const field = z.xor([
    z.strictObject({ alias, selector: z.string().min(1).max(1024).describe('The authorized top-frame field selector.') }),
    z.strictObject({ alias, ref: z.string().regex(/^(?:s\d+e)?\d+$/).describe('A current top-frame snapshot reference.') }),
  ]);
  const fill = createTool({
    name: PRIVATE_FILL,
    description: 'The safe method for passwords and configured secrets. Use a provisioned alias from the schema and the field in your own tab or web popup. Never ask for the password. The tool does not return or log the value. It fills without submitting. Use browser_submit_secret to explicitly submit the protected form.',
    schema: field,
    async handle(context, { alias, ...target }) {
      if (!context.withPrivateTab) return sessionRequired();
      const entry = aliases.get(alias)!;
      return context.withPrivateTab(entry.connectionId, async (send, sessionId, assertPermitted, signal) => {
        const ready = await send('private_fill_prepare', {
          ...target, alias, origin: entry.origin,
          authorizedSelector: entry.selector, inputType: entry.inputType, sessionId,
        });
        if (ready.error?.code === 'UNKNOWN_TOOL') return errorResult('This browser extension does not support private credential filling.');
        const ticket = (ready.result as { ticket?: unknown } | undefined)?.ticket;
        if (ready.success !== true || !preparationTicket.safeParse(ticket).success) {
          return errorResult('Private fill was refused. Check the authorized origin, field, and session tab.');
        }
        assertPermitted();

        let value: string;
        try {
          value = await resolveSecret(entry.source, process.env, signal);
        } catch {
          return errorResult('Could not read the configured credential source.');
        }
        const filled = await send('private_fill_write', { ticket, value, sessionId });
        if (filled.success !== true || (filled.result as { filled?: unknown } | undefined)?.filled !== true) {
          return errorResult('Private fill could not be verified. The document may have changed.');
        }
        return textResult('Filled the authorized field. Use browser_submit_secret to submit explicitly.');
      });
    },
  });
  const submit = createTool({
    name: PRIVATE_SUBMIT,
    description: 'Explicitly submit the form already filled by browser_fill_secret on this session tab. Requires a same-origin POST form and returns only a status.',
    schema: z.strictObject({ alias }),
    async handle(context, params) {
      if (!context.withPrivateTab) return sessionRequired();
      const entry = aliases.get(params.alias)!;
      return context.withPrivateTab(entry.connectionId, async (send, sessionId) => {
        const response = await send('private_fill_submit', {
          alias: params.alias, origin: entry.origin, authorizedSelector: entry.selector, sessionId,
        });
        return response.success === true && (response.result as { submitted?: unknown } | undefined)?.submitted === true
          ? textResult('Requested submission of the authorized form.')
          : errorResult('Private submission was refused. Use the same session tab and a same-origin POST form.');
      });
    },
  });

  // createTool wraps schema failures with Zod's diagnostic, which can include caller input.
  // Validate before entering the wrapper and use a constant error for both argument shapes.
  const schema = z.strictObject({ alias });
  const shape = fill.schema.inputSchema;
  // Keep the accepted top-level property shape explicit for MCP clients and routing.
  const variants = (shape.oneOf ?? shape.anyOf) as Array<{
    properties: Record<string, unknown>; required: string[];
  }>;
  fill.schema.inputSchema = {
    type: 'object',
    properties: { ...variants[0].properties, ...variants[1].properties },
    required: ['alias'],
    additionalProperties: false,
    oneOf: [{ required: ['selector'] }, { required: ['ref'] }],
  };
  return [privateErrors(fill, field), privateErrors(submit, schema)];
}

function privateErrors(tool: Tool, schema: z.ZodType): Tool {
  return {
    ...tool,
    async handle(context: Context, args) {
      if (!schema.safeParse(args).success) return errorResult('Invalid private credential arguments. Use a configured alias and the advertised destination fields.');
      try {
        return await tool.handle(context, args);
      } catch {
        return errorResult('Private credential operation failed. Check the selected browser and session tab.');
      }
    },
  };
}

export function sessionRequired() {
  return errorResult('Private credential tools require an owned tab over the MCP HTTP transport.');
}
