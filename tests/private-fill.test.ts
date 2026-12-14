import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context, ExtensionResponse } from '../src/types.js';
import { createSessionTabs } from '../src/session-tabs.js';
import { getAllTools } from '../src/tools/index.js';
import type { SecretAliases } from '../src/secret-source.js';
import { fakeContext } from './helpers/fake-context.js';

const canary = '  SYNTHETIC-only-321  ';
const selector = '#pass';
const alias = 'fixture';
const ticket = '67774d05-72c1-4bbb-987d-4c7a2c311c34';
let dir: string;
let aliases: SecretAliases;
let valuePath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ajb-private-tool-'));
  await chmod(dir, 0o700);
  valuePath = join(dir, 'value');
  await writeFile(valuePath, canary);
  await chmod(valuePath, 0o600);
  aliases = new Map([[alias, {
    connectionId: 'paired', origin: 'https://login.example.test',
    selector, inputType: 'password', source: { type: 'file', path: valuePath },
  }]]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const answer = (result: unknown): ExtensionResponse => ({ id: '', success: true, result });

function harness() {
  let epoch = 'original';
  let owner = 'session-1';
  const send = vi.fn<Context['send']>().mockImplementation(async (type) =>
    answer(type === 'private_fill_prepare' ? { ticket } : { filled: true, ignored: canary }));
  const browser = {
    ...fakeContext().context,
    listConnections: () => [{ connectionId: 'paired', connectionEpoch: epoch }] as ReturnType<Context['listConnections']>,
    send,
  };
  const registry = createSessionTabs({
    ownerOf: () => ({ sessionId: owner, sessionClosed: false }),
    claim: () => false,
    privateTargetOwnedBy: (_connection, _tab, session) => session === owner,
  });
  const forSession = (id = owner, paired = true, signal?: AbortSignal) =>
    registry.route(browser, id, 'paired', { explicitTabId: 7, paired, signal });
  const fill = getAllTools(aliases).find(tool => tool.schema.name === 'browser_fill_secret')!;
  const submit = getAllTools(aliases).find(tool => tool.schema.name === 'browser_submit_secret')!;
  return {
    send, fill, submit, forSession, registry,
    disconnect: () => { epoch = 'replacement'; },
    transfer: () => { owner = 'session-2'; },
  };
}

describe('private fill routing and results', () => {
  it('advertises aliases only, keeps other configured features, and hides unrestricted Node execution', () => {
    vi.stubEnv('OP_CONNECT_HOST', 'http://connect.invalid:8080');
    vi.stubEnv('OP_CONNECT_WRITE_TOKEN', 'fake-write-token');
    vi.stubEnv('AGENT_BROWSER_SAVE_VAULTS', 'jl5w33zmwcgl4ypvle7chbxu5i');
    const before = getAllTools().map(tool => tool.schema.name);
    const after = getAllTools(aliases);
    const schema = after.find(tool => tool.schema.name === 'browser_fill_secret')!.schema;
    expect(after.map(tool => tool.schema.name)).toEqual([
      ...before.filter(name => name !== 'browser_run_code_unsafe'), 'browser_fill_secret', 'browser_submit_secret',
    ]);
    expect(JSON.stringify(schema)).toContain(alias);
    expect(JSON.stringify(schema)).not.toContain(valuePath);
    expect(JSON.stringify(schema)).not.toContain('login.example.test');
  });

  it('uses the pinned owned tab and discards extension data other than the fixed acknowledgment', async () => {
    const { send, fill, forSession } = harness();
    const result = await fill.handle(forSession(), { alias, selector });
    expect(result.isError).not.toBe(true);
    expect(send.mock.calls.map(([type, args]) => [type, args?.targetTabId])).toEqual([
      ['private_fill_prepare', 7], ['private_fill_write', 7],
    ]);
    expect(send.mock.calls[0][1]).not.toHaveProperty('value');
    expect(send.mock.calls[1][1]).toHaveProperty('value', canary);
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it.each([
    { selector, secretRef: 'op://Fixture/Item/password' },
    { alias: 'op://Fixture/Item/password', selector },
    { alias, selector, text: canary },
    { alias, selector, path: '/synthetic/path' },
    { alias, selector, ref: 's1e1' },
    { alias, ref: 'f4:s1e1' },
  ])('refuses obsolete references and extraneous arguments', async args => {
    const { send, fill, forSession } = harness();
    const result = await fill.handle(forSession(), args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(canary);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not contact the extension for an unpaired connection or foreign tab', async () => {
    const { send, fill, forSession } = harness();
    expect((await fill.handle(forSession('session-1', false), { alias, selector })).isError).toBe(true);
    expect((await fill.handle(forSession('session-2'), { alias, selector })).isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not submit after cancellation while waiting for the browser queue', async () => {
    const { registry, submit, send, forSession } = harness();
    const gate = Promise.withResolvers<void>();
    const first = registry.exclusive('paired', () => gate.promise);
    const controller = new AbortController();
    const result = submit.handle(forSession('session-1', true, controller.signal), { alias });
    controller.abort();
    gate.resolve();
    await first;
    expect((await result).isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['closed session', 'invalid ticket', 'nonboolean success'])('does not read the provider after %s', async mode => {
    const bin = join(dir, 'op');
    const marker = join(dir, 'provider-read');
    await writeFile(bin, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');
process.stdout.write('synthetic');
`, { mode: 0o700 });
    const entry = aliases.get(alias)!;
    aliases = new Map([[alias, { ...entry, source: { type: '1password', reference: 'op://Fixture/Example/Password' } }]]);
    vi.stubEnv('AGENT_BROWSER_OP_BIN', bin);
    const { registry, fill, send, forSession } = harness();
    send.mockImplementationOnce(async () => {
      if (mode === 'closed session') registry.sessionClosed('session-1');
      if (mode === 'invalid ticket') return answer({ ticket: '-'.repeat(36) });
      if (mode === 'nonboolean success') return { ...answer({ ticket }), success: 1 as unknown as boolean };
      return answer({ ticket });
    });
    expect((await fill.handle(forSession(), { alias, selector })).isError).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(stat(marker)).rejects.toHaveProperty('code', 'ENOENT');
  });

  it.each(['ready', 'changed connection', 'changed owner'])('withholds the value after %s refusal or change', async mode => {
    const { send, fill, forSession, disconnect, transfer } = harness();
    send.mockImplementationOnce(async () => {
      if (mode === 'changed connection') disconnect();
      if (mode === 'changed owner') transfer();
      return mode === 'ready'
        ? { id: '', success: false, error: { code: 'REFUSED', message: canary } }
        : answer({ ticket });
    });
    const result = await fill.handle(forSession(), { alias, selector });
    expect(result.isError).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it('keeps ordinary browser_type warning behavior', async () => {
    const tool = getAllTools().find(candidate => candidate.schema.name === 'browser_type')!;
    const { context } = fakeContext({ warning: 'the field holds 0 characters after typing 3' });
    const result = await tool.handle(context, { selector: '#note', text: 'abc', clear: true });
    expect(JSON.stringify(result)).toContain('the field holds 0 characters after typing 3');
  });
});
