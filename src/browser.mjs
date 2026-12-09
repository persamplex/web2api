import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';
import { webURL } from './config.mjs';
import { browserProxy } from './network.mjs';

export const checks = [
  ['navigate', 'Navigation'], ['ready', 'Application ready'], ['input', 'Prompt input'],
  ['send', 'Send action'], ['generation', 'Generation signal'], ['response', 'Assistant response'],
  ['stream', 'Incremental response'], ['newChat', 'New conversation'], ['model', 'Model discovery'],
  ['session', 'Session restoration']
];
const selectorNames = ['input', 'send', 'user', 'response', 'generating', 'newChat', 'model', 'signedIn', 'modelMenu', 'modelOption'];
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,95}$/;

export function adapterFrom(value) {
  if (!value || typeof value !== 'object') throw new Error('Provide an adapter object');
  const url = webURL(value.url);
  const model = value.model;
  if (typeof model !== 'string' || !modelPattern.test(model)) throw new Error('Enter a valid model ID');
  const modelLabel = value.modelLabel?.trim();
  if (!modelLabel || modelLabel.length > 200) throw new Error('Enter the model label displayed by the website');
  const origins = value.origins ?? [];
  if (!Array.isArray(origins) || origins.length > 16) throw new Error('Supply up to 16 supporting origins');
  const selectors = {};
  for (const key of selectorNames) {
    const selector = value.selectors?.[key];
    if (['signedIn', 'modelMenu', 'modelOption'].includes(key) && !selector) continue;
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 500) throw new Error('Supply the ' + key + ' CSS selector');
    selectors[key] = selector.trim();
  }
  if (Boolean(selectors.modelMenu) !== Boolean(selectors.modelOption)) throw new Error('Provide both model menu and option selectors');
  const alternatives = value.models ?? [];
  if (!Array.isArray(alternatives) || alternatives.length > 7) throw new Error('Provide up to seven additional models');
  const ids = new Set([model]), labels = new Set([modelLabel]);
  const models = alternatives.map(item => {
    const id = item?.id, label = typeof item?.label === 'string' ? item.label.trim() : '';
    if (typeof id !== 'string' || !modelPattern.test(id) || !label || label.length > 200 || ids.has(id) || labels.has(label)) {
      throw new Error('Each additional model needs a distinct valid ID and a distinct visible label');
    }
    ids.add(id);
    labels.add(label);
    return { id, label };
  });
  return { url: url.href, model, modelLabel, models, origins: [...new Set(origins.map(origin => {
    const parsed = webURL(origin);
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('Supporting URLs must be origins');
    return parsed.origin;
  }))].sort(), selectors };
}

const css = (page, selector) => page.locator('css=' + selector);
const text = (page, selector) => css(page, selector).last().innerText();
const cancel = signal => signal?.throwIfAborted();

export class BrowserEngine {
  browser;
  opening;
  active = 0;
  constructor(config) {
    this.config = config;
  }
  async start() {
    this.opening ??= chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
      chromiumSandbox: process.env.CHROMIUM_SANDBOX !== '0',
      proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
      args: ['--disable-quic', '--disable-background-networking', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
    }).then(browser => {
      this.browser = browser;
      browser.once('disconnected', () => { this.browser = undefined; });
      return browser;
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }
  async context(url, allowed = [], storageState, trace = () => {}) {
    if (this.active >= this.config.maxContexts) throw new Error('Browser context limit reached');
    this.active++;
    let context, proxy;
    try {
      const expected = new Set([webURL(url).origin, ...allowed.map(value => webURL(value).origin)]);
      const browser = this.browser?.isConnected() ? this.browser : await this.start();
      proxy = await browserProxy(this.config, expected, trace);
      context = await browser.newContext({
        proxy: { server: proxy.url, bypass: '<-loopback>' },
        viewport: { width: 1000, height: 600 }, storageState, serviceWorkers: 'block', acceptDownloads: false
      });
      await context.route('**/*', route => {
        let permit = false;
        try { permit = expected.has(webURL(route.request().url()).origin); } catch { /* non-web request */ }
        return permit ? route.continue() : route.abort('blockedbyclient');
      });
      await context.routeWebSocket('**/*', socket => socket.close({ code: 1008, reason: 'WebSocket unavailable for this context' }));
      let requests = 0, failed = 0, pages = 0, eventBudget = 150;
      context.on('page', page => {
        pages++;
        page.on('crash', () => trace('browser.page_crashed', {}, 'error'));
        page.on('pageerror', () => {
          if (eventBudget-- > 0) trace('browser.page_error', {}, 'warn');
        });
        page.on('console', message => {
          if (eventBudget-- > 0) trace('browser.console', { reason: message.type() }, 'debug');
        });
      });
      context.on('request', request => {
        requests++;
        if (eventBudget-- > 0) trace('browser.request', { method: request.method(), resource_type: request.resourceType() }, 'debug');
      });
      context.on('response', response => {
        const status = response.status();
        if (status >= 400) failed++;
        if (eventBudget-- > 0) trace('browser.response', { status, resource_type: response.request().resourceType() }, 'debug');
      });
      context.on('requestfinished', request => {
        if (eventBudget-- > 0) {
          const timing = request.timing();
          trace('browser.request_finished', { resource_type: request.resourceType(),
            duration_ms: timing.responseEnd >= 0 ? Math.round(timing.responseEnd) : undefined,
            ttfb_ms: timing.responseStart >= 0 ? Math.round(timing.responseStart) : undefined
          }, 'debug');
        }
      });
      context.on('requestfailed', request => {
        failed++;
        if (eventBudget-- > 0) trace('browser.request_failed', { resource_type: request.resourceType() }, 'debug');
      });
      trace('browser.context_opened', { contexts: this.active });
      context.once('close', () => {
        this.active--;
        proxy.close();
        trace('browser.context_closed', { contexts: this.active, requests, failed, pages });
      });
      return context;
    } catch (error) {
      this.active--;
      await context?.close();
      proxy?.close();
      throw error;
    }
  }
  async page(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(5000, this.config.timeout));
    page.setDefaultNavigationTimeout(this.config.navigation);
    return page;
  }
  async close() {
    const browser = this.browser ?? await this.opening?.catch(() => undefined);
    await browser?.close();
  }
}

async function selectedLabel(locator) {
  return locator.evaluate(element => (element instanceof HTMLSelectElement ?
    element.selectedOptions[0]?.label || '' : element.innerText || '').trim());
}

export async function discoverModels(page, selectors) {
  const current = css(page, selectors.model);
  const selected = await selectedLabel(current);
  const native = await current.evaluate(element => element instanceof HTMLSelectElement ?
    Array.from(element.options).filter(option => !option.disabled && !option.hidden && !option.closest('optgroup')?.disabled)
      .map(option => option.label.trim()) : null);
  if (native) return { selected, labels: [...new Set(native.filter(Boolean))].slice(0, 40) };
  if (!selectors.modelMenu) return { selected, labels: [selected].filter(Boolean) };
  await css(page, selectors.modelMenu).click();
  try {
    const options = css(page, selectors.modelOption).filter({ visible: true });
    await options.first().waitFor();
    return { selected, labels: [...new Set((await options.allTextContents()).map(label => label.trim()).filter(Boolean))].slice(0, 40) };
  } finally { await page.keyboard.press('Escape'); }
}

export async function selectModel(page, adapter, label) {
  const selectors = adapter.selectors;
  const current = css(page, selectors.model);
  if (await selectedLabel(current) === label) return;
  if (await current.evaluate(element => element instanceof HTMLSelectElement)) await current.selectOption({ label });
  else if (selectors.modelMenu) {
    await css(page, selectors.modelMenu).click();
    const exactLabel = new RegExp(String.raw`^\s*` + RegExp.escape(label) + String.raw`\s*$`);
    await css(page, selectors.modelOption).filter({ hasText: exactLabel, visible: true }).click();
  }
  await current.evaluate((element, expected) => {
    const label = element instanceof HTMLSelectElement ? element.selectedOptions[0]?.label : element.innerText;
    if (label?.trim() !== expected) throw new Error('The active model did not match the requested model');
  }, label);
}

export async function inspect(page, point) {
  return page.evaluate(({ x, y } = {}) => {
    function selector(element) {
      if (element.id && document.querySelectorAll('#' + CSS.escape(element.id)).length === 1) return '#' + CSS.escape(element.id);
      for (const name of ['data-testid', 'aria-label', 'name']) {
        const value = element.getAttribute(name);
        if (!value) continue;
        const candidate = element.localName + '[' + name + '=' + CSS.escape(value) + ']';
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      const path = [];
      for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
        const index = Array.prototype.indexOf.call(node.parentElement.children, node);
        path.unshift(node.localName + ':nth-child(' + (index + 1) + ')');
      }
      return path.join(' > ');
    }
    const visible = element => Boolean(element.getClientRects().length) && getComputedStyle(element).visibility === 'visible';
    const matchers = {
      input: 'textarea,[role=textbox],[contenteditable=true],input[type=text]',
      send: 'button[type=submit],button[aria-label*=send i],[data-testid*=send i]',
      user: '[data-role=user],[data-message-author-role=user]',
      response: '[data-role=assistant],[data-message-author-role=assistant],[role=log] article',
      generating: '[aria-busy=true],button[aria-label*=stop i]',
      newChat: 'button[aria-label*=new i],a[aria-label*=new i],[data-testid*=new-chat i]',
      model: '[aria-label*=model i],[data-testid*=model i]'
    };
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const found = document.elementFromPoint(x, y);
      return found ? { selector: selector(found), tag: found.localName } : null;
    }
    return Object.fromEntries(Object.entries(matchers).map(([field, query]) => [
      field, Array.from(document.querySelectorAll(query)).filter(visible).slice(0, 5).map(element => ({
        selector: ['user', 'response', 'generating'].includes(field) ? query : selector(element),
        confidence: field === 'input' || field === 'send' ? 'medium' : 'low'
      }))
    ]));
  }, point);
}

export async function generate(page, adapter, prompt, { signal, timeout, step = async (_, operation) => operation(), delta = async () => {}, verifyStream = false }) {
  const s = adapter.selectors;
  let baseline, users;
  await step('ready', async () => {
    cancel(signal);
    await css(page, s.input).waitFor({ state: 'visible' });
    if (s.signedIn && !await css(page, s.signedIn).first().isVisible()) throw new Error('The saved website login is not visible');
  });
  await step('input', async () => {
    baseline = await css(page, s.response).count();
    users = await css(page, s.user).count();
    const input = css(page, s.input);
    if (!await input.isEditable()) throw new Error('The prompt selector is not editable');
    await input.fill(prompt);
    const inputText = await input.evaluate(element => element.value ?? element.innerText);
    if (inputText !== prompt) throw new Error('Prompt readback differs from supplied text');
  });
  await step('send', async () => {
    cancel(signal);
    await css(page, s.send).click();
    await css(page, s.user).nth(users).waitFor({ state: 'visible' });
    if ((await text(page, s.user)).trim() !== prompt.trim()) throw new Error('The new user message did not match the prompt');
  });
  let started = false, previous = '', chunks = 0;
  let generationStartedAt, firstTextAt, lastTextAt;
  const submittedAt = performance.now();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    cancel(signal);
    const snapshot = await page.evaluate(({ response, generating, baseline }) => {
      const messages = document.querySelectorAll(response);
      const busy = Array.from(document.querySelectorAll(generating)).some(node =>
        node.getClientRects().length && getComputedStyle(node).visibility === 'visible');
      const value = messages.length > baseline ? messages[messages.length - 1].innerText : '';
      return { busy, value };
    }, { response: s.response, generating: s.generating, baseline });
    if (!started && snapshot.busy) {
      started = true;
      generationStartedAt = performance.now();
      await step('generation', async () => {}, generationStartedAt - submittedAt);
    }
    if (snapshot.value !== previous) {
      if (!snapshot.value.startsWith(previous)) throw new Error('The website rewrote text that had already been streamed');
      if (snapshot.value.length > 100000) throw new Error('Response exceeds the supported character limit');
      await delta(snapshot.value.slice(previous.length));
      previous = snapshot.value;
      chunks++;
      lastTextAt = performance.now();
      firstTextAt ??= lastTextAt;
    }
    if (started && !snapshot.busy && previous.trim()) {
      await step('response', async () => {
        if (await css(page, s.response).count() !== baseline + 1) throw new Error('Expected exactly one new assistant response');
      }, performance.now() - generationStartedAt);
      if (verifyStream) await step('stream', async () => {
        if (chunks < 2) throw new Error('Only one response update was observed. Verify the generation selector and retry.');
      }, lastTextAt - firstTextAt);
      return previous;
    }
    await sleep(65, undefined, { signal });
  }
  throw new Error(started ? 'Generation did not complete before the deadline' : 'The generation indicator was never visible');
}

export async function validate(engine, page, adapter, signal, report, trace) {
  const results = [];
  const step = async (id, operation, measured) => {
    cancel(signal);
    const started = performance.now();
    report({ id, state: 'Running' });
    try {
      const value = await operation();
      results.push({ id, state: 'Passed', ms: Math.round(measured ?? performance.now() - started) });
      report(results.at(-1));
      return value;
    } catch (error) {
      const message = error.name === 'TimeoutError' ? 'Timed out while checking the configured selectors or URL' : error.message.slice(0, 240);
      results.push({ id, state: signal.aborted ? 'Cancelled' : 'Failed', ms: Math.round(performance.now() - started), message });
      report(results.at(-1));
      throw new Error(message);
    }
  };
  if (webURL(page.url()).origin !== webURL(adapter.url).origin) throw new Error('Open the adapter origin in the browser first');
  await step('navigate', async () => {
    const result = page.url() === adapter.url ? await page.reload({ waitUntil: 'domcontentloaded' }) : await page.goto(adapter.url, { waitUntil: 'domcontentloaded' });
    if (!result?.ok() || webURL(page.url()).origin !== webURL(adapter.url).origin) throw new Error('Navigation did not load the expected origin');
  });
  await step('model', async () => {
    const discovery = await discoverModels(page, adapter.selectors);
    const labels = [adapter.modelLabel, ...adapter.models.map(model => model.label)];
    if (labels.some(label => !discovery.labels.includes(label))) throw new Error('A configured model label was not discovered');
    await selectModel(page, adapter, adapter.modelLabel);
  });
  await step('newChat', async () => {
    await css(page, adapter.selectors.newChat).click();
    await css(page, adapter.selectors.input).waitFor({ state: 'visible' });
    await css(page, adapter.selectors.response).first().waitFor({ state: 'detached' });
    if (await css(page, adapter.selectors.user).count()) throw new Error('The new conversation still contains user messages');
    await selectModel(page, adapter, adapter.modelLabel);
  });
  const started = performance.now();
  try {
    await generate(page, adapter, 'Reply with a short greeting for this integration test.', {
      timeout: engine.config.timeout, signal, step, verifyStream: true
    });
  } catch (error) {
    const id = ['input', 'send', 'generation', 'response', 'stream'].find(field => !results.some(result => result.id === field));
    if (id) report({ id, state: signal.aborted ? 'Cancelled' : 'Failed', ms: Math.round(performance.now() - started), message: error.message.slice(0, 240) });
    throw error;
  }
  for (const [index, model] of adapter.models.entries()) {
    await step('model_' + (index + 2), async () => {
      await css(page, adapter.selectors.newChat).click();
      await css(page, adapter.selectors.response).first().waitFor({ state: 'detached' });
      await selectModel(page, adapter, model.label);
      await generate(page, adapter, 'Reply with a short greeting for this integration test.', {
        timeout: engine.config.timeout, signal, verifyStream: true
      });
    });
  }
  const session = await step('session', async () => {
    const state = await page.context().storageState({ indexedDB: true });
    const restored = await engine.context(adapter.url, adapter.origins, state, trace);
    try {
      const verification = await engine.page(restored);
      const result = await verification.goto(adapter.url, { waitUntil: 'domcontentloaded' });
      if (!result?.ok()) throw new Error('The restored context could not open the target');
      await css(verification, adapter.selectors.signedIn || adapter.selectors.input).first().waitFor({ state: 'visible' });
      return state;
    } finally { await restored.close(); }
  });
  return { results, session };
}
