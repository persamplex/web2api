import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import OpenAI from 'openai';
import { createApp } from '../src/server.mjs';
import { configuration } from '../src/config.mjs';
import { publicAddress } from '../src/network.mjs';
import { fixture, fixtureAdapter } from './fixture.mjs';

async function until(callback, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await callback();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('Wait deadline exceeded');
}
test('network address classification', () => {
  for (const address of ['127.2.3.4', '169.254.169.254', '10.1.1.1', '100.64.0.1', '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
    assert.equal(publicAddress(address), false, address);
  }
  assert.equal(publicAddress('8.8.8.8'), true);
});
test('browser integration, approval, SDK compatibility, isolation and persistence', { timeout: 80000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'web2api-test-'));
  const target = await fixture();
  const adapter = fixtureAdapter(target.url);
  process.env.ADMIN_PASSWORD = 'ci-fixture-only-password';
  process.env.DATA_DIR = temp;
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.PRIVATE_BROWSER_ORIGINS = new URL(target.url).origin;
  process.env.REQUEST_TIMEOUT_MS = '15000';
  let app = await createApp(configuration());
  t.after(async () => {
    await app.close();
    await target.close();
    await rm(temp, { recursive: true, force: true });
  });
  let address = await app.start();
  let origin = 'http://127.0.0.1:' + address.port;
  let cookie, csrf;
  async function admin(path, method = 'GET', body, token = csrf) {
    const headers = { Origin: origin };
    if (cookie) headers.Cookie = cookie;
    if (token) headers['X-CSRF-Token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + '/admin/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, cookie: response.headers.get('set-cookie'), body: await response.json() };
  }
  await until(async () => (await fetch(origin + '/ready')).ok);
  assert.equal((await admin('health')).status, 401);
  assert.equal((await admin('login', 'POST', { password: 'wrong' })).status, 401);
  const login = await admin('login', 'POST', { password: process.env.ADMIN_PASSWORD });
  assert.equal(login.status, 200);
  assert.match(login.cookie, /HttpOnly; SameSite=Strict/);
  cookie = login.cookie.split(';')[0];
  csrf = login.body.csrf;
  assert.equal((await admin('keys', 'POST', { name: 'rejected' }, '')).status, 403);
  assert.equal((await admin('lab/open', 'POST', { url: 'http://127.0.0.1:1' })).status, 502);
  assert.equal((await admin('lab/open', 'POST', { url: target.url + 'redirect' })).status, 502);
  assert.equal((await admin('lab/open', 'POST', { url: target.url })).status, 200);
  assert.equal((await admin('lab/approve', 'POST', adapter)).status, 409);
  const screenshot = await fetch(origin + '/admin/lab/frame', { headers: { Cookie: cookie } });
  assert.equal(screenshot.status, 200);
  assert.ok((await screenshot.arrayBuffer()).byteLength > 1000);
  assert.equal((await admin('lab/validate', 'POST', { ...adapter, selectors: { ...adapter.selectors, model: '#does-not-exist' } })).status, 202);
  const rejected = await until(async () => {
    const { body } = await admin('lab');
    return body.error && body;
  });
  assert.equal(rejected.checks.find(check => check.id === 'model').state, 'Failed');
  assert.equal((await admin('lab/approve', 'POST', adapter)).status, 409);
  assert.equal((await admin('lab/validate', 'POST', adapter)).status, 202);
  const result = await until(async () => {
    const { body } = await admin('lab');
    return !body.busy && body;
  });
  assert.equal(result.approved, true, JSON.stringify(result));
  assert.equal(result.checks.length, 10);
  assert.ok(result.checks.every(check => check.state === 'Passed'));
  assert.equal((await admin('lab/approve', 'POST', { ...adapter, model: 'unverified' })).status, 409);
  assert.equal((await admin('lab/approve', 'POST', adapter)).status, 201);
  const first = (await admin('keys', 'POST', { name: 'test key' })).body;
  const second = (await admin('keys', 'POST', { name: 'independent key' })).body;
  const client = key => new OpenAI({ apiKey: key, baseURL: origin + '/v1', maxRetries: 0 });
  let sdk = client(first.key);
  assert.equal((await sdk.models.list()).data[0].id, adapter.model);
  const messages = [{ role: 'user', content: 'hello' }];
  const chat = await sdk.chat.completions.create({ model: adapter.model, messages });
  assert.equal(chat.choices[0].message.content, 'Fixture reply received.');
  const stream = await sdk.chat.completions.create({ model: adapter.model, messages, stream: true });
  const chunks = [];
  for await (const event of stream) chunks.push(event.choices[0].delta.content ?? '');
  assert.equal(chunks.join(''), chat.choices[0].message.content);
  assert.ok(chunks.filter(Boolean).length > 1);
  const answer = await sdk.responses.create({ model: adapter.model, input: 'hello' });
  assert.equal(answer.output_text, chat.choices[0].message.content);
  assert.equal((await sdk.responses.retrieve(answer.id)).id, answer.id);
  assert.equal((await sdk.responses.inputItems.list(answer.id)).data.length, 1);
  await assert.rejects(client(second.key).responses.retrieve(answer.id), { status: 404 });
  const responseStream = await sdk.responses.create({ model: adapter.model, input: 'again', previous_response_id: answer.id, stream: true, store: false });
  let text = '', finalized, seq = 0;
  for await (const event of responseStream) {
    assert.equal(event.sequence_number, seq++);
    if (event.type === 'response.output_text.delta') text += event.delta;
    if (event.type === 'response.completed') finalized = event.response;
  }
  assert.equal(text, answer.output_text);
  assert.equal(finalized.status, 'completed');
  await assert.rejects(sdk.responses.retrieve(finalized.id), { status: 404 });
  if (process.env.PYTHON_SDK_CHECK) {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await promisify(execFile)(process.env.PYTHON_SDK_CHECK, ['tests/python_sdk.py'], {
      env: { ...process.env, WEB2API_TEST_ADDRESS: origin + '/v1', WEB2API_TEST_KEY: first.key }, timeout: 15000
    });
  }
  const metrics = (await admin('events')).body;
  assert.ok(metrics.some(event => event.kind === 'responses' && event.ms > 0));
  assert.ok(metrics.some(event => event.kind === 'validation.model' && event.outcome === 'failed'));
  assert.equal(app.engine.active, 1);
  t.diagnostic('Measured fixture execution in ms: ' + JSON.stringify(metrics.filter(event =>
    ['chat.completions', 'responses'].includes(event.kind)).map(event => [event.kind, event.ms])));
  await app.close();
  app = await createApp(configuration());
  address = await app.start();
  origin = 'http://127.0.0.1:' + address.port;
  sdk = client(first.key);
  assert.equal((await sdk.models.list()).data[0].id, adapter.model);
  assert.equal((await sdk.responses.retrieve(answer.id)).output_text, text);
  assert.equal((await sdk.responses.delete(answer.id)).deleted, true);
  await assert.rejects(sdk.responses.retrieve(answer.id), { status: 404 });
  const newLogin = await admin('login', 'POST', { password: process.env.ADMIN_PASSWORD });
  cookie = newLogin.cookie.split(';')[0];
  csrf = newLogin.body.csrf;
  assert.equal((await admin('keys/' + second.id, 'DELETE')).status, 200);
  await assert.rejects(client(second.key).models.list(), { status: 401 });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined, chromiumSandbox: process.env.CHROMIUM_SANDBOX !== '0' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const caught = [];
    page.on('pageerror', error => caught.push(error.message));
    await page.goto(origin);
    if (process.env.WEB2API_LOGIN_SCREENSHOT) {
      await page.locator('#password').waitFor();
      await page.screenshot({ path: process.env.WEB2API_LOGIN_SCREENSHOT });
    }
    await page.locator('#password').fill(process.env.ADMIN_PASSWORD);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Integration Lab', exact: true }).waitFor();
    await page.locator('#address').fill(target.url);
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await page.locator('#frame').waitFor();
    await page.locator('#adapter').fill(JSON.stringify({ ...adapter, model: 'relay-echo-preview' }, null, 2));
    await page.getByRole('button', { name: 'Validate' }).click();
    await until(async () => await page.locator('#approve').isEnabled(), 15000);
    if (process.env.WEB2API_SCREENSHOT) {
      await page.locator('#adapter').evaluate(element => { element.scrollTop = 0; });
      await sleep(900);
      await page.screenshot({ path: process.env.WEB2API_SCREENSHOT, fullPage: true });
    }
    await page.getByRole('button', { name: 'Models', exact: true }).click();
    await page.getByRole('cell', { name: 'relay-echo', exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(caught, []);
  } finally { await browser.close(); }
});
