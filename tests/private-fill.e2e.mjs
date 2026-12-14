import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const extension = resolve(process.env.AJB_TEST_EXTENSION ?? join(root, '..', 'extension', 'dist'));
const dir = await mkdtemp(join(tmpdir(), 'ajb-private-e2e-'));
await chmod(dir, 0o700);
const canaryFile = '  fixture-file-\u00e9-\u{1f512}  ';
const canaryOp = '  fixture-popup-\u00f8  ';
const opError = 'FIXTURE-RESOLVER-STDERR';
const opReference = 'op://Fixture Vault/Example/Password';
let id;
const legacyId = randomUUID();
const otherId = randomUUID();
let token;
const legacyToken = randomUUID();
const otherToken = randomUUID();
const backgroundLog = [];
const outputs = [];
let serverLog = '';
let postCount = 0;
let submittedValueMatches = false;
let releaseDelayed;
let browser;
let processHandle;
let socket;
let http;
let secondHttp;
const clients = [];

async function privateFile(name, value, mode = 0o600) {
  const path = join(dir, name);
  await writeFile(path, value);
  await chmod(path, mode);
  return path;
}

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function until(fn, label, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const result = await fn();
      if (result) return result;
    } catch {}
    await delay(80);
  }
  throw new Error('Timed out waiting for ' + label);
}

function fixturePage(request, response) {
  const url = new URL(request.url, 'http://fixture.test');
  if (url.pathname === '/submit') {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      postCount++;
      submittedValueMatches = new URLSearchParams(Buffer.concat(chunks).toString()).get('password') === canaryOp;
      response.end('Fixture submission complete');
    });
    return;
  }
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>Login fixture</title>
  <a id="open-popup" href="/popup" onclick="window.open(this.href,'fixture','popup,width=460,height=400');return false">Open web popup</a>
  <iframe src="/frame" ${url.pathname === '/frame' ? 'hidden srcdoc="nested"' : ''}></iframe>
  <form method="post" action="/submit">
  <label for="password">Fixture password</label><input id="password" name="password" type="password" aria-label="Fixture password">
  <input type="hidden" name="action" value="clobber"><input type="hidden" name="method" value="clobber"><input type="hidden" name="target" value="clobber">
  <input id="other" type="password"><button>Sign in</button></form>
  <script>password.addEventListener('change', () => {
    setTimeout(() => {
      if (!password.value) return;
      console.log(password.value);
      document.title = password.value;
      history.replaceState(null, '', '?echo=' + encodeURIComponent(password.value));
      fetch('/echo-request', {method:'POST', body: password.value});
    }, 350);
  });</script>`);
}

async function connect(httpUrl) {
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', httpUrl));
  const client = new Client({ name: 'private-fill-fixture', version: '1' });
  await client.connect(transport);
  clients.push(client);
  return client;
}

const inline = result => result.content?.map(item => item.text ?? '').join('\n') ?? '';
async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  outputs.push(JSON.stringify(result));
  return result;
}
async function ok(client, name, args) {
  const result = await call(client, name, args);
  assert.equal(Boolean(result.isError), false, inline(result));
  return inline(result);
}
async function refused(client, name, args, expected) {
  const result = await call(client, name, args);
  assert.equal(Boolean(result.isError), true, name);
  if (expected) assert.match(inline(result), expected);
}
async function tab(client, url, connection = id) {
  return Number((await ok(client, 'browser_new_tab', { url, connection })).match(/id: (\d+)/)?.[1]);
}
const valueMatches = (page, value) => page.locator('#password').evaluate((input, expected) => input.value === expected, value);
const pageUrl = (page, path) => new URL(page.url()).pathname === path;
function assertClean() {
  const capture = [serverLog, ...backgroundLog, ...outputs].join('\n');
  for (const canary of [canaryFile.trim(), canaryOp.trim(), 'fixture-file-', 'fixture-popup-', opError, opReference]) {
    assert.equal(capture.includes(canary), false, 'Credential fixture marker appeared in a result or project log');
  }
}

try {
  http = createServer(fixturePage);
  secondHttp = createServer(fixturePage);
  const origin = 'http://127.0.0.1:' + await start(http);
  const otherOrigin = 'http://127.0.0.1:' + await start(secondHttp);
  const portProbe = createSocket();
  const httpPort = await start(portProbe);
  await new Promise(resolve => portProbe.close(resolve));
  const wsProbe = createSocket();
  const wsPort = await start(wsProbe);
  await new Promise(resolve => wsProbe.close(resolve));
  const httpUrl = 'http://127.0.0.1:' + httpPort;
  const wsUrl = 'ws://127.0.0.1:' + wsPort;
  const valuePath = await privateFile('value', canaryFile);
  const setupOrigin = 'https://127.0.0.1:' + httpPort;
  const setupPath = await privateFile('setup.json', JSON.stringify({
    origin: setupOrigin, wsUrl: 'wss://setup.example.test/ws', lanCidrs: ['127.0.0.0/8'],
    baseUrl: 'https://models.example.test/v1', apiKey: 'fixture-key',
    mcpUrl: 'https://gateway.example.test/mcp', mcpToken: 'fixture-token',
  }));
  const aliasPath = join(dir, 'aliases.json');
  const tokenPath = await privateFile('tokens.json', JSON.stringify({ tokens: [
    { token: legacyToken, connectionId: legacyId, label: 'fixture-legacy' },
    { token: otherToken, connectionId: otherId, label: 'fixture-reconnect', bound: true },
  ] }));
  function startCandidate(env) {
    const child = spawn(process.execPath, ['dist/http-server.js'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
        ...process.env, MCP_HTTP_PORT: String(httpPort), MCP_HTTP_HOST: '127.0.0.1',
        BROWSER_WS_PORT: String(wsPort), BROWSER_WS_HOST: '127.0.0.1', BROWSER_TOKEN_STORE: tokenPath,
        AGENT_BROWSER_SETUP_FILE: setupPath, BROWSER_WS_TOKEN: '', BROWSER_ALLOW_PAIRING: 'false',
        AGENT_BROWSER_FILL_SECRET_ENABLED: 'true', AGENT_BROWSER_ALLOW_UNSAFE_CODE: '1',
        ...env,
      },
    });
    child.stdout.on('data', chunk => { serverLog += chunk; });
    child.stderr.on('data', chunk => { serverLog += chunk; });
    return child;
  }
  processHandle = startCandidate({ AGENT_BROWSER_SECRET_ALIASES_FILE: '' });
  await until(async () => (await fetch(httpUrl + '/healthz')).ok, 'previous configuration without aliases');
  const oldClient = await connect(httpUrl);
  assert.ok(!(await oldClient.listTools()).tools.some(tool => tool.name === 'browser_fill_secret'));
  await oldClient.close();
  async function setup(action, body, requestOrigin, headers = {}) {
    const response = await fetch(httpUrl + '/setup/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: requestOrigin, ...headers },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, 'Fixture LAN setup ' + action + ': HTTP ' + response.status);
    return response.json();
  }
  const extensionOrigin = 'chrome-extension://' + 'a'.repeat(32);
  const exchange = await setup('start', { host: 'Fixture', profile: 'Chromium' }, extensionOrigin);
  await setup('approve', { code: exchange.approvalCode }, setupOrigin, { 'sec-fetch-site': 'same-origin' });
  const { config } = await setup('status', { pollSecret: exchange.pollSecret }, extensionOrigin);
  ({ connectionId: id, token } = config);
  assert.notEqual(id, legacyId);
  const shutdown = once(processHandle, 'exit');
  processHandle.kill();
  await shutdown;
  processHandle = undefined;

  const statePath = join(dir, 'op-invocations');
  const releasePath = join(dir, 'release');
  const binary = await privateFile('op-fixture', `#!${process.execPath}
const fs = require('node:fs');
const [command, reference, option] = process.argv.slice(2);
if (command !== 'read' || option !== '--no-newline') process.exit(2);
fs.appendFileSync(process.env.TEST_INVOKES, 'called\\n');
process.stderr.write(${JSON.stringify(opError)});
if (reference.endsWith('/Broken')) {
  process.stdout.write(${JSON.stringify(canaryOp)});
  process.exitCode = 1;
} else if (reference.endsWith('/Delayed')) {
  const timer = setInterval(() => {
    if (!fs.existsSync(process.env.TEST_RELEASE)) return;
    clearInterval(timer);
    process.stdout.write(${JSON.stringify(canaryOp)});
  }, 50);
} else {
  process.stdout.write(${JSON.stringify(canaryOp)});
}
`, 0o700);
  const entry = { connectionId: id, origin, selector: '#password' };
  const op = reference => ({ type: '1password', reference });
  await privateFile('aliases.json', JSON.stringify({
    'fixture-web': { ...entry, source: { type: 'file', path: valuePath } },
    'fixture-popup': { ...entry, source: op(opReference) },
    'fixture-broken': { ...entry, source: op('op://Fixture/Item/Broken') },
    'fixture-delayed': { ...entry, source: op('op://Fixture/Item/Delayed') },
    'fixture-reconnect': { ...entry, connectionId: otherId, source: op('op://Fixture/Item/Delayed') },
    'fixture-legacy': { ...entry, connectionId: legacyId, source: { type: 'file', path: valuePath } },
  }));
  const invoked = async () => (await readFile(statePath, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  releaseDelayed = () => writeFile(releasePath, '');
  processHandle = startCandidate({
    AGENT_BROWSER_SECRET_ALIASES_FILE: aliasPath,
    AGENT_BROWSER_OP_BIN: binary, AGENT_BROWSER_OP_BACKEND: 'service-account', OP_SERVICE_ACCOUNT_TOKEN: 'synthetic',
    TEST_INVOKES: statePath, TEST_RELEASE: releasePath,
  });
  await until(async () => (await fetch(httpUrl + '/healthz')).ok, 'candidate HTTP server');
  const a = await connect(httpUrl);
  const b = await connect(httpUrl);
  const { tools } = await a.listTools();
  const fill = tools.find(tool => tool.name === 'browser_fill_secret');
  assert.ok(fill);
  for (const name of ['browser_fill_secret', 'browser_submit_secret']) {
    const properties = tools.find(tool => tool.name === name).inputSchema.properties;
    assert.equal(properties.tabId.minimum, 1);
    assert.equal(properties.tabId.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(new RegExp(properties.connection.pattern).test('   '), false);
  }
  assert.ok(tools.some(tool => tool.name === 'browser_submit_secret'));
  assert.ok(!tools.some(tool => tool.name === 'browser_run_code_unsafe' || tool.name.startsWith('private_fill_')));
  const advertised = JSON.stringify(fill);
  for (const metadata of [opReference, valuePath, origin, token]) assert.ok(!advertised.includes(metadata));
  const alias = name => {
    const property = fill.inputSchema.properties.alias;
    const listed = property.enum ?? [property.const];
    assert.ok(listed.includes(name), 'Client discovers alias through tools/list');
    return listed.find(item => item === name);
  };

  browser = await chromium.launchPersistentContext(join(dir, 'profile'), {
    headless: false, args: [
      '--no-sandbox', '--no-proxy-server', '--disable-background-networking',
      '--disable-extensions-except=' + extension, '--load-extension=' + extension,
    ],
  });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
  worker.on('console', message => { backgroundLog.push(message.text()); });
  // Seed the same local config and token binding that pairing would leave. Only this test profile exists.
  await worker.evaluate(async id => {
    await chrome.storage.local.set({ 'ajb.connectionId': id });
  }, id);
  const panel = await browser.newPage();
  await panel.goto(new URL('/src/sidepanel/index.html', worker.url()).href);
  const saved = await panel.evaluate(({ wsUrl, token }) => chrome.runtime.sendMessage({
    action: 'saveServerConfig', payload: { serverUrl: wsUrl, token, label: 'fixture-chromium' },
  }), { wsUrl, token });
  assert.equal(saved.success, true);
  await panel.close();
  await until(async () => (await (await fetch(httpUrl + '/connections')).json()).connections.some(c => c.connectionId === id && c.open === true), 'paired Chromium').catch(error => {
    if (process.env.AJB_TEST_DIAGNOSTICS === '1') console.error(serverLog, backgroundLog);
    throw error;
  });

  const wrong = await tab(a, otherOrigin + '/wrong-port');
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#password', tabId: wrong }, /refused/i);
  const webId = await tab(a, origin + '/web');
  assert.ok(webId > 0);
  const web = await until(() => browser.pages().find(page => pageUrl(page, '/web')), 'session tab');
  const foreign = await browser.newPage();
  await foreign.goto(origin + '/personal');
  const foreignId = Number((await ok(a, 'browser_list_tabs', { connection: id })).match(/\[(\d+)\][^\n]*\n[^\n]*\/personal/)?.[1]);
  assert.ok(foreignId > 0);
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#password', tabId: foreignId }, /owned/i);
  for (const tabId of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
    await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#password', tabId }, /invalid tabId/i);
  }
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#password', connection: '   ', tabId: webId }, /invalid private credential connection/i);
  await refused(b, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#password', connection: id, tabId: webId }, /owned/i);
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#other', tabId: webId }, /refused/i);
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), ref: 'f1:s1e1', tabId: webId });
  await refused(a, 'browser_fill_secret', { alias: opReference, selector: '#password', tabId: webId });
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), text: canaryFile, selector: '#password', tabId: webId });
  assert.equal(await invoked(), 0, 'wrong destinations and arguments are refused before resolution');
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-broken'), selector: '#password', tabId: webId }, /source/);

  const raceUrl = origin + '/race';
  const raced = await tab(a, raceUrl);
  const racePage = await until(() => browser.pages().find(page => pageUrl(page, '/race')), 'racing tab');
  // Seeing the URL only means the navigation committed. Wait for the field and the extension's content script.
  await racePage.waitForURL(raceUrl, { waitUntil: 'load' });
  await racePage.locator('#password').waitFor({ state: 'visible' });
  assert.match(await ok(a, 'browser_state', { tabId: raced }), /input:password "Fixture password"/);
  const before = await invoked();
  await Promise.all([
    refused(a, 'browser_fill_secret', { alias: alias('fixture-delayed'), selector: '#password', tabId: raced }, /verified/i),
    (async () => {
      await until(async () => await invoked() > before, 'reader started');
      await racePage.goto(origin + '/replacement');
      await releaseDelayed();
    })(),
  ]);
  assert.equal(await valueMatches(racePage, ''), true);
  await rm(releasePath);

  const cancelledId = await tab(a, origin + '/cancelled');
  const cancelledPage = await until(() => browser.pages().find(page => pageUrl(page, '/cancelled')), 'cancellation fixture');
  const controller = new AbortController();
  const readsBeforeCancel = await invoked();
  const cancelled = a.callTool({
    name: 'browser_fill_secret',
    arguments: { alias: alias('fixture-delayed'), selector: '#password', tabId: cancelledId },
  }, undefined, { signal: controller.signal }).then(
    () => { throw new Error('Expected the MCP call to be cancelled'); },
    error => assert.equal(Boolean(error), true),
  );
  await until(async () => await invoked() > readsBeforeCancel, 'resolver started for cancelled fill');
  controller.abort();
  await cancelled;
  const cancelledAt = Date.now();
  await ok(a, 'browser_state', { tabId: cancelledId });
  assert.ok(Date.now() - cancelledAt < 5000, 'HTTP cancellation must release the queue before the provider times out');
  assert.equal(await valueMatches(cancelledPage, ''), true);
  await ok(a, 'browser_close_tab', { tabId: cancelledId });

  await ok(a, 'browser_switch_tab', { tabId: foreignId });
  const unrelatedPromise = browser.waitForEvent('page');
  await ok(a, 'browser_click', { selector: '#open-popup', tabId: foreignId });
  const unrelated = await unrelatedPromise;
  await unrelated.waitForURL('**/popup');
  assert.equal(await unrelated.opener(), foreign);
  const unrelatedId = Number((await ok(a, 'browser_list_tabs', { connection: id })).match(/\[(\d+)\][^\n]*\n[^\n]*\/popup/)?.[1]);
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), selector: '#password', tabId: unrelatedId }, /owned/i);
  await unrelated.close();

  const popupOpened = browser.waitForEvent('page');
  const clicked = await ok(a, 'browser_click', { selector: '#open-popup', tabId: webId });
  const popup = await popupOpened;
  await popup.waitForURL('**/popup');
  assert.equal(await popup.opener(), web);
  const popupId = Number(clicked.match(/\[id:\s*(\d+)\]/i)?.[1] ??
    (await ok(a, 'browser_list_tabs', { connection: id })).match(/\[(\d+)\][^\n]*\n[^\n]*\/popup/)?.[1]);
  assert.ok(popupId > 0);
  const snapshot = await ok(a, 'browser_state', { tabId: popupId });
  const passwordLine = snapshot.split('\n').find(line => /input:password.*Fixture password/i.test(line));
  const ref = passwordLine?.match(/\[(s\d+e\d+|\d+)(?:\||\])/i)?.[1];
  assert.ok(ref, 'normal browser_state exposed the top-frame password field ref');
  const updatedSnapshot = await ok(a, 'browser_state', { tabId: popupId });
  const updatedRef = updatedSnapshot.split('\n').find(line => /input:password.*Fixture password/i.test(line))?.match(/\[(s\d+e\d+|\d+)(?:\||\])/i)?.[1];
  assert.ok(updatedRef && updatedRef !== ref);
  await refused(a, 'browser_fill_secret', { alias: alias('fixture-popup'), ref, tabId: popupId }, /refused/i);
  await ok(a, 'browser_fill_secret', { alias: alias('fixture-popup'), ref: updatedRef, tabId: popupId });
  assert.equal(await valueMatches(popup, canaryOp), true);
  assert.equal(postCount, 0, 'fill never submits implicitly');
  await delay(500);
  for (const [name, args] of [
    ['browser_state', {}], ['browser_snapshot', {}], ['browser_get_console_logs', { all: true }],
    ['browser_get_text', { selector: 'body' }], ['browser_get_html', {}], ['browser_evaluate', { code: 'document.querySelector("#password").value' }],
    ['browser_network_requests', {}], ['browser_screenshot', {}],
  ]) {
    await refused(a, name, { ...args, tabId: popupId });
  }
  await ok(b, 'browser_list_tabs', { connection: id });
  await refused(a, 'browser_submit_secret', { alias: alias('fixture-web'), tabId: popupId }, /refused/i);
  await popup.evaluate(() => {
    const form = document.querySelector('form');
    form.addEventListener('formdata', () => form.setAttribute('target', '_blank'), { once: true });
  });
  await refused(a, 'browser_submit_secret', { alias: alias('fixture-popup'), tabId: popupId }, /refused/i);
  assert.equal(postCount, 0);
  await popup.evaluate(() => document.querySelector('form').removeAttribute('target'));
  assert.equal(await valueMatches(popup, canaryOp), true);
  assertClean();
  await ok(a, 'browser_submit_secret', { alias: alias('fixture-popup'), tabId: popupId });
  await until(() => postCount > 0, 'browser POST');
  assert.equal(postCount, 1);
  assert.equal(submittedValueMatches, true, 'Fixture received the exact Unicode credential');
  await refused(a, 'browser_state', { tabId: popupId });
  await ok(a, 'browser_close_tab', { tabId: popupId });
  await ok(a, 'browser_fill_secret', { alias: alias('fixture-web'), selector: '#password', tabId: webId });
  assert.equal(await valueMatches(web, canaryFile), true);
  await refused(a, 'browser_state', { tabId: webId });
  await ok(a, 'browser_close_tab', { tabId: webId });

  async function fakeBrowser(receivedTypes, connectionId = otherId, connectionToken = otherToken) {
    const socket = new WebSocket(wsUrl + '/?' + new URLSearchParams({ connectionId, token: connectionToken }), {
      origin: 'chrome-extension://' + 'b'.repeat(32),
    });
    socket.on('message', data => {
      const request = JSON.parse(String(data));
      receivedTypes.push(request.type);
      const result = {
        browser_list_tabs: { tabs: [], windowPerSession: true },
        browser_new_tab: { tab: { id: 401, connected: true }, windowId: 2 },
        private_fill_prepare: { ticket: randomUUID() },
      }[request.type];
      socket.send(JSON.stringify({ id: request.id, success: true, result }));
    });
    await once(socket, 'open');
    return socket;
  }

  const originalCalls = [];
  const replacementCalls = [];
  const legacyCalls = [];
  const legacy = await fakeBrowser(legacyCalls, legacyId, legacyToken);
  try {
    const legacyTab = await tab(b, origin + '/legacy', legacyId);
    await refused(b, 'browser_fill_secret', {
      alias: alias('fixture-legacy'), selector: '#password', tabId: legacyTab, connection: legacyId,
    }, /LAN setup/);
    assert.ok(!legacyCalls.includes('private_fill_prepare'));
  } finally {
    legacy.terminate();
  }
  socket = await fakeBrowser(originalCalls);
  const selectedTab = await tab(a, origin + '/reconnect', otherId);
  const readsBeforeRestart = await invoked();
  const disconnected = refused(a, 'browser_fill_secret', {
    alias: alias('fixture-reconnect'), selector: '#password', tabId: selectedTab,
  });
  await until(async () => await invoked() > readsBeforeRestart, 'resolver started on old socket');
  const previous = socket;
  const closed = once(previous, 'close');
  socket = await fakeBrowser(replacementCalls);
  await closed;
  await releaseDelayed();
  await disconnected;
  assert.ok(originalCalls.includes('private_fill_prepare'));
  assert.ok(!originalCalls.includes('private_fill_write') && !replacementCalls.includes('private_fill_write'));
  assertClean();
  console.log('Private fill E2E passed (MCP tools/list and tools/call, Chromium web and window.open popup, both sources, session and navigation isolation).');
} finally {
  await releaseDelayed?.().catch(() => {});
  for (const client of clients) await client.close().catch(() => {});
  socket?.terminate();
  await browser?.close().catch(() => {});
  if (processHandle?.exitCode === null && processHandle.signalCode === null) {
    const exited = once(processHandle, 'exit');
    processHandle.kill();
    await exited.catch(() => {});
  }
  http?.close();
  secondHttp?.close();
  await rm(dir, { recursive: true, force: true });
}
