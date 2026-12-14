import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const MAX_SECRET_BYTES = 16_384;
const aliasPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const configuredPath = z.string().refine(value => isAbsolute(value) && !value.includes('\0'));
const origin = z.string().refine(value => {
  try {
    const url = new URL(value);
    return value === url.origin && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch {
    return false;
  }
});
const opReference = z.string().regex(/^op:\/\/[^/?#]+\/[^/?#]+\/(?:[^/?#]+\/)?[^/?#]+(?:\?[^#]+)?$/)
  .refine(value => !/[\x00-\x1f\x7f]/.test(value));
const entry = z.strictObject({
  connectionId: z.string().min(1).max(128),
  origin,
  selector: z.string().trim().min(1).max(1024),
  inputType: z.enum(['password', 'text']).default('password'),
  source: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('file'), path: configuredPath }),
    z.strictObject({ type: z.literal('1password'), reference: opReference }),
  ]),
});
const entries = z.record(z.string().regex(aliasPattern), entry);

export type SecretEntry = z.infer<typeof entry>;
export type SecretAliases = ReadonlyMap<string, SecretEntry>;

async function readPrivateFile(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > limit) {
      throw new Error('Expected a bounded private regular file.');
    }
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error('Configured file is too large.');
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function loadSecretAliases(env: NodeJS.ProcessEnv = process.env): Promise<SecretAliases> {
  if (env.AGENT_BROWSER_FILL_SECRET_ENABLED !== 'true') return new Map();
  try {
    const path = configuredPath.parse(env.AGENT_BROWSER_SECRET_ALIASES_FILE);
    const parsed = entries.parse(JSON.parse(utf8.decode(await readPrivateFile(path, 64 * 1024))));
    return new Map(Object.entries(parsed));
  } catch {
    throw new Error('Invalid private secret alias configuration. Check AGENT_BROWSER_SECRET_ALIASES_FILE and its permissions.');
  }
}

/**
 * Where `op` reads from, chosen with AGENT_BROWSER_OP_BACKEND:
 *   unset            the environment as it is (service account token, Connect, or the desktop app)
 *   connect          a 1Password Connect server (OP_CONNECT_HOST + OP_CONNECT_TOKEN); the service
 *                    account token is removed, so the read never spends its daily quota
 *   service-account  OP_SERVICE_ACCOUNT_TOKEN; OP_CONNECT_* are removed (op refuses both at once)
 * Any other value is an error: there is no silent fallback to the service account.
 */
export function opEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const raw = env.AGENT_BROWSER_OP_BACKEND;
  if (raw === undefined) return env;
  const backend = raw.trim().toLowerCase();
  const out: NodeJS.ProcessEnv = { ...env };
  if (backend === 'connect') {
    // A token pasted with its trailing newline breaks the Authorization header.
    const host = (env.OP_CONNECT_HOST ?? '').trim();
    const token = (env.OP_CONNECT_TOKEN ?? '').trim();
    if (!host || !token) throw new Error('AGENT_BROWSER_OP_BACKEND=connect needs OP_CONNECT_HOST and OP_CONNECT_TOKEN');
    out.OP_CONNECT_HOST = host;
    out.OP_CONNECT_TOKEN = token;
    delete out.OP_SERVICE_ACCOUNT_TOKEN;
    return out;
  }
  if (backend === 'service-account') {
    if (!env.OP_SERVICE_ACCOUNT_TOKEN?.trim()) {
      throw new Error('AGENT_BROWSER_OP_BACKEND=service-account needs OP_SERVICE_ACCOUNT_TOKEN');
    }
    delete out.OP_CONNECT_HOST;
    delete out.OP_CONNECT_TOKEN;
    return out;
  }
  throw new Error(`AGENT_BROWSER_OP_BACKEND must be connect or service-account, not '${raw}'`);
}

export async function resolveSecret(
  source: SecretEntry['source'],
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<string> {
  try {
    signal?.throwIfAborted();
    const bytes = source.type === 'file'
      ? await readPrivateFile(source.path, MAX_SECRET_BYTES)
      : (await promisify(execFile)(env.AGENT_BROWSER_OP_BIN || 'op', ['read', source.reference, '--no-newline'], {
        shell: false,
        encoding: 'buffer',
        maxBuffer: MAX_SECRET_BYTES,
        timeout: 15_000,
        killSignal: 'SIGKILL',
        signal,
        env: opEnv(env),
      })).stdout;
    const value = utf8.decode(bytes);
    // HTML password/text inputs remove line breaks. Reject values Chrome cannot write exactly.
    if (!value || /[\r\n\0]/.test(value)) throw new Error('Unsupported credential text.');
    return value;
  } catch {
    // execFile errors can contain the command, provider reference, stdout and stderr.
    throw new Error('The configured credential source did not return valid single-line UTF-8 text.');
  }
}
