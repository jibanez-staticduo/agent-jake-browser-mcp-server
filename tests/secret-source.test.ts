import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSecretAliases, resolveSecret } from '../src/secret-source.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ajb-secret-source-')); await chmod(dir, 0o700); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('private credential sources', () => {
  it('preserves UTF-8 and surrounding spaces, and rejects newline, public files and symlinks', async () => {
    const path = join(dir, 'value');
    const source = { type: 'file', path } as const;
    const value = '  synthetic-' + String.fromCodePoint(0x1f512) + '  ';
    await writeFile(path, value, { mode: 0o600 });
    await chmod(path, 0o600);
    expect(await resolveSecret(source)).toBe(value);
    await writeFile(path, value + '\n');
    await expect(resolveSecret(source)).rejects.toThrow('valid single-line UTF-8');
    await writeFile(path, Buffer.from([0xff]));
    await expect(resolveSecret(source)).rejects.toThrow('valid single-line UTF-8');
    await writeFile(path, Buffer.alloc(16_385, 'x'));
    await expect(resolveSecret(source)).rejects.toThrow('valid single-line UTF-8');
    await writeFile(path, value);
    await chmod(path, 0o644);
    await expect(resolveSecret(source)).rejects.toThrow('valid single-line UTF-8');
    await chmod(path, 0o600);
    const link = join(dir, 'link');
    await symlink(path, link);
    await expect(resolveSecret({ ...source, path: link })).rejects.toThrow('valid single-line UTF-8');
  });

  it('uses the operator binary without a shell, disables the CLI newline and keeps its output private', async () => {
    const bin = join(dir, 'fake-op');
    const reference = 'op://Fixture Vault/Item; literal/Password';
    await writeFile(bin, `#!${process.execPath}
const [command, reference, option] = process.argv.slice(2);
if (command !== 'read' || reference !== process.env.EXPECTED || option !== '--no-newline') process.exit(2);
if (process.env.OP_SERVICE_ACCOUNT_TOKEN) process.exit(3);
process.stdout.write(' synthetic-op ');
process.stderr.write('synthetic-stderr');
if (process.env.FAIL) process.exitCode = 4;
`, { mode: 0o700 });
    const env = {
      AGENT_BROWSER_OP_BIN: bin, EXPECTED: reference, AGENT_BROWSER_OP_BACKEND: 'connect',
      OP_CONNECT_HOST: 'http://127.0.0.1:1', OP_CONNECT_TOKEN: 'dummy', OP_SERVICE_ACCOUNT_TOKEN: 'dummy',
    };
    const source = { type: '1password', reference } as const;
    expect(await resolveSecret(source, env)).toBe(' synthetic-op ');
    const otp = 'op://Fixture/Example/otp-field-id?attribute=otp';
    await expect(resolveSecret({ ...source, reference: otp }, { ...env, EXPECTED: otp })).resolves.toBe(' synthetic-op ');
    await expect(resolveSecret(source, { ...env, FAIL: '1' })).rejects.toThrow(
      /^The configured credential source did not return valid single-line UTF-8 text\.$/,
    );
  });

  it('loads only explicit operator entries from a private file and redacts configuration errors', async () => {
    const path = join(dir, 'aliases.json');
    const env = { AGENT_BROWSER_FILL_SECRET_ENABLED: 'true', AGENT_BROWSER_SECRET_ALIASES_FILE: path };
    const source = { type: 'file', path: join(dir, 'value') };
    const item = { connectionId: 'fixture', origin: 'https://login.example.test', selector: '#password', source };
    await writeFile(path, JSON.stringify({ fixture: item }), { mode: 0o600 });
    await chmod(path, 0o600);
    expect((await loadSecretAliases(env)).get('fixture')).toEqual({ ...item, inputType: 'password' });
    await writeFile(path, JSON.stringify({ fixture: { ...item, origin: 'https://fixture.test/unsafe' } }));
    await expect(loadSecretAliases(env)).rejects.toThrow(
      /^Invalid private secret alias configuration\. Check AGENT_BROWSER_SECRET_ALIASES_FILE and its permissions\.$/,
    );
    expect((await loadSecretAliases({})).size).toBe(0);
  });
});
