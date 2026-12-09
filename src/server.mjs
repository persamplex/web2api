import http from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { configuration, webURL } from './config.mjs';
import { BrowserEngine, adapterFrom, checks, inspect, validate } from './browser.mjs';
import { database } from './store.mjs';
import { gateway, HttpError, Queue } from './api.mjs';

const secrets = () => randomBytes(32).toString('base64url');
const freshChecks = () => Object.fromEntries(checks.map(([id, label]) => [id, { id, label, state: 'Pending' }]));
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bad = (message, status = 400) => new HttpError(status, message);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/styles.css', ['styles.css', 'text/css']]
]);
const dir = fileURLToPath(new URL('../public/', import.meta.url));

async function bodyOf(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw bad('Expected application/json', 415);
  if (Number(req.headers['content-length']) > 262144) throw bad('Request body is too large', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262144) throw bad('Request body is too large', 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw bad('Expected a JSON object');
  }
}

function limiter(limit, duration) {
  const values = new Map();
  return key => {
    const now = Date.now();
    const entry = values.get(key);
    if (entry?.ends > now) return ++entry.count <= limit;
    if (values.size > 2000) {
      for (const [id, value] of values) if (value.ends <= now) values.delete(id);
      if (values.size > 2000) return false;
    }
    values.set(key, { count: 1, ends: now + duration });
    return true;
  };
}

export async function createApp(config = configuration()) {
  const store = database(config.dir);
  const engine = new BrowserEngine(config);
  const queue = new Queue(Math.min(config.concurrent, config.maxContexts - 1), config.queue);
  const api = gateway({ store, config, engine, queue });
  const sessions = new Map();
  const loginRate = limiter(8, 60000);
  const apiRate = limiter(60, 60000);
  const digest = value => createHmac('sha256', config.apiSecret).update(value).digest('hex');
  let sampleAt = performance.now(), cpuAt = process.cpuUsage(), cpuPercent = 0;
  async function closeLab(lab) {
    lab?.job?.abort();
    await lab?.context.close();
  }
  function invalidate(lab) {
    lab.approval = undefined;
    for (const result of Object.values(lab.results)) if (result.state === 'Passed') result.state = 'Stale';
  }
  function pack(lab) {
    if (!lab) return { url: null, tabs: [], checks: Object.values(freshChecks()), cookies: 0 };
    if (lab.approval && lab.approval.expires <= Date.now()) invalidate(lab);
    return {
      url: lab.page.url(), checks: Object.values(lab.results), cookies: lab.cookies ?? 0,
      approved: Boolean(lab.approval), busy: Boolean(lab.job || lab.working), error: lab.error ?? '', dialog: lab.dialog?.type() ?? null,
      tabs: lab.context.pages().map(page => ({ url: page.url(), active: page === lab.page }))
    };
  }
  async function setupPage(lab, page) {
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(config.navigation);
    page.on('dialog', dialog => { lab.dialog = dialog; });
    page.on('close', () => {
      lab.dialog = null;
      if (lab.page === page) lab.page = lab.context.pages()[0] ?? page;
    });
    return page;
  }
  const timer = setInterval(() => {
    for (const [id, session] of sessions) if (session.expires <= Date.now()) {
      sessions.delete(id);
      void closeLab(session.lab).catch(error => console.error('Context cleanup:', error.name));
    }
    const now = performance.now();
    const diff = process.cpuUsage(cpuAt);
    cpuPercent = Math.round((diff.user + diff.system) / (now - sampleAt)) / 10;
    sampleAt = now;
    cpuAt = process.cpuUsage();
    store.prune(Date.now() - config.retention * 86400000);
  }, 10000).unref();

  const server = http.createServer({ requestTimeout: 20000, maxHeaderSize: 16384 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const send = (status, data, type = 'application/json') => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    const method = req.method;
    let path;
    try {
      path = new URL(req.url, 'http://web2api.invalid').pathname;
      if (method === 'GET' && staticFiles.has(path)) {
        const [file, type] = staticFiles.get(path);
        return send(200, await readFile(dir + file), type);
      }
      if (method === 'GET' && path === '/health') return send(200, { status: 'ok' });
      if (method === 'GET' && path === '/ready') {
        const ready = Boolean(engine.browser?.isConnected());
        return send(ready ? 200 : 503, { status: ready ? 'ready' : 'starting' });
      }
      if (path.startsWith('/v1/')) {
        const token = (req.headers.authorization ?? '').match(/^Bearer (w2a_[A-Za-z0-9_-]{43})$/)?.[1];
        const key = token && store.key(digest(token));
        if (!key) throw new HttpError(401, 'Invalid API key', 'invalid_api_key');
        if (!apiRate(key.id)) throw new HttpError(429, 'API key rate limit exceeded', 'rate_limit_exceeded');
        return await api({ path, method, owner: key.id, body: method === 'POST' ? await bodyOf(req) : null, res, send });
      }
      if (!path.startsWith('/admin/')) throw bad('Route not found', 404);
      const origin = config.publicURL?.origin ?? 'http://' + req.headers.host;
      if (!['GET', 'HEAD'].includes(method) && (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site')) throw bad('Origin check failed', 403);
      const secure = config.publicURL?.protocol === 'https:';
      const cookie = (value, age) => 'w2a_admin=' + value + '; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=' + age + (secure ? '; Secure' : '');
      const token = (req.headers.cookie ?? '').match(/(?:^|; *)w2a_admin=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
      const session = token && sessions.get(digest(token));
      if (path === '/admin/login' && method === 'POST') {
        if (!loginRate(req.socket.remoteAddress)) throw bad('Too many login attempts. Try again in a minute.', 429);
        const body = await bodyOf(req);
        if (!config.checkPassword(body.password)) {
          store.event('login', 'failed');
          throw bad('Incorrect administrator password', 401);
        }
        if (sessions.size >= 24) throw bad('Administrator session limit reached', 429);
        if (session) {
          sessions.delete(digest(token));
          await closeLab(session.lab);
        }
        const secret = secrets();
        const csrf = secrets();
        sessions.set(digest(secret), { csrf, expires: Date.now() + 8 * 3600000, opening: false });
        res.setHeader('Set-Cookie', cookie(secret, 8 * 3600));
        store.event('login', 'passed');
        return send(200, { csrf });
      }
      if (!session || session.expires <= Date.now()) throw bad('Sign in to continue', 401);
      if (method !== 'GET' && req.headers['x-csrf-token'] !== session.csrf) throw bad('CSRF token check failed', 403);
      if (path === '/admin/logout' && method === 'POST') {
        sessions.delete(digest(token));
        res.setHeader('Set-Cookie', cookie('', 0));
        await closeLab(session.lab);
        return send(200, { signedOut: true });
      }
      if (path === '/admin/me' && method === 'GET') return send(200, { csrf: session.csrf });
      if (path === '/admin/health' && method === 'GET') return send(200, {
        version: '0.1.0', healthy: true, chromium: Boolean(engine.browser?.isConnected()), contexts: engine.active,
        tasks: queue.running, queued: queue.pending.length, cpu: cpuPercent, ram: process.memoryUsage.rss(), uptime: process.uptime(), baseURL: origin + '/v1'
      });
      if (path === '/admin/events' && method === 'GET') return send(200, store.events());
      if (path === '/admin/websites' && method === 'GET') return send(200, store.websites().map(row => ({
        ...row, adapter: JSON.parse(row.adapter), validation: JSON.parse(row.validation)
      })));
      if (path.startsWith('/admin/websites/') && method === 'DELETE') {
        const id = path.split('/').at(-1);
        if (!store.removeWebsite(id)) throw bad('Website missing', 404);
        store.event('website.remove', 'passed', null, id);
        return send(200, { deleted: true });
      }
      if (path === '/admin/keys' && method === 'GET') return send(200, store.keys());
      if (path === '/admin/keys' && method === 'POST') {
        const body = await bodyOf(req);
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) throw bad('Enter a key name');
        const id = randomUUID(), key = 'w2a_' + secrets();
        store.addKey(id, digest(key), body.name.trim());
        store.event('key.create', 'passed', null, id);
        return send(201, { id, key });
      }
      if (path.startsWith('/admin/keys/') && method === 'DELETE') {
        const id = path.split('/').at(-1);
        if (!store.revoke(id)) throw bad('Active API key missing', 404);
        store.event('key.revoke', 'passed', null, id);
        return send(200, { revoked: true });
      }
      if (path === '/admin/lab' && method === 'GET') return send(200, pack(session.lab?.page.isClosed() ? undefined : session.lab));
      if (path === '/admin/lab/open' && method === 'POST') {
        if (session.opening || session.lab?.working || session.lab?.job) throw bad('Another browser operation is running', 409);
        const { url, origins = [] } = await bodyOf(req);
        const target = webURL(url);
        if (!Array.isArray(origins) || origins.length > 16) throw bad('Supply up to 16 supporting origins');
        const allowed = [...new Set(origins.map(value => webURL(value).origin))].sort();
        session.opening = true;
        let context;
        try {
          const existing = session.lab;
          if (existing && existing.origin === target.origin && JSON.stringify(existing.allowed) === JSON.stringify(allowed) && !existing.page.isClosed()) {
            invalidate(existing);
            const result = await existing.page.goto(target.href, { waitUntil: 'domcontentloaded' });
            if (!result?.ok() || webURL(existing.page.url()).origin !== target.origin) throw bad('Target returned an HTTP error or redirected outside the selected origin', 502);
            return send(200, pack(existing));
          }
          await closeLab(existing);
          session.lab = undefined;
          context = await engine.context(target.href, allowed);
          const lab = { context, allowed, origin: target.origin, results: freshChecks() };
          context.on('page', page => { void setupPage(lab, page); });
          lab.page = await engine.page(context);
          const result = await lab.page.goto(target.href, { waitUntil: 'domcontentloaded' });
          if (!result?.ok() || webURL(lab.page.url()).origin !== target.origin) throw bad('Target returned an HTTP error or redirected outside the selected origin', 502);
          lab.cookies = (await context.cookies()).length;
          if (!sessions.has(digest(token))) throw bad('Session ended', 401);
          session.lab = lab;
          return send(200, pack(lab));
        } catch (error) {
          await context?.close();
          if (error instanceof HttpError) throw error;
          throw bad('Browser could not open this URL. Verify the origin, Chromium availability, and network policy.', 502);
        } finally { session.opening = false; }
      }
      const lab = session.lab;
      if (!lab || lab.page.isClosed()) throw bad('Open a website in the lab first', 409);
      if (path === '/admin/lab/frame' && method === 'GET') {
        if (lab.dialog || lab.shooting) return send(409, { error: 'Frame temporarily unavailable' });
        lab.shooting = true;
        try {
          const image = await lab.page.screenshot({ type: 'jpeg', quality: 68, timeout: 1250 });
          const etag = '"' + createHash('sha1').update(image).digest('hex') + '"';
          res.setHeader('ETag', etag);
          if (req.headers['if-none-match'] === etag) return res.writeHead(304).end();
          return send(200, image, 'image/jpeg');
        } catch {
          return send(503, { error: 'Frame temporarily unavailable' });
        } finally { lab.shooting = false; }
      }
      if (path === '/admin/lab/stop' && method === 'POST') {
        lab.job?.abort();
        return send(200, pack(lab));
      }
      if (path === '/admin/lab/dialog' && method === 'POST') {
        const body = await bodyOf(req);
        if (!lab.dialog) throw bad('There is no active browser dialog', 409);
        const dialog = lab.dialog;
        lab.dialog = null;
        if (body.accept === true) await dialog.accept(typeof body.text === 'string' ? body.text.slice(0, 1000) : undefined);
        else await dialog.dismiss();
        invalidate(lab);
        return send(200, pack(lab));
      }
      if (path === '/admin/lab/discover' && method === 'GET') return send(200, await inspect(lab.page));
      if (lab.working || lab.job || session.opening) throw bad('Another browser operation is running', 409);
      if (path === '/admin/lab/action' && method === 'POST') {
        const body = await bodyOf(req);
        const { action, x, y, value } = body;
        lab.working = true;
        try {
          const point = [x, y].every(Number.isFinite) && x >= 0 && x <= 1000 && y >= 0 && y <= 600;
          if (action === 'inspect' && point) return send(200, await inspect(lab.page, { x, y }));
          invalidate(lab);
          const page = lab.page;
          const navigation = { waitUntil: 'domcontentloaded', timeout: config.navigation };
          if (action === 'back') await page.goBack(navigation);
          else if (action === 'forward') await page.goForward(navigation);
          else if (action === 'reload') await page.reload(navigation);
          else if (action === 'click' && point) await page.mouse.click(x, y);
          else if (action === 'scroll' && Number.isFinite(value)) await page.mouse.wheel(0, Math.max(-1800, Math.min(1800, value)));
          else if (action === 'type' && typeof value === 'string' && value.length <= 8000) await page.keyboard.insertText(value);
          else if (action === 'key' && typeof value === 'string' && /^(?:Backspace|Delete|Enter|Escape|Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Control\+a)$/.test(value)) await page.keyboard.press(value);
          else if (action === 'tab' && Number.isInteger(value) && lab.context.pages()[value]) lab.page = lab.context.pages()[value];
          else if (action === 'new-tab' && lab.context.pages().length < 8) lab.page = await engine.page(lab.context);
          else if (action === 'close-tab' && lab.context.pages().length > 1) await page.close();
          else throw bad('Unsupported browser action');
          return send(200, pack(lab));
        } finally { lab.working = false; }
      }
      if (['/admin/lab/validate', '/admin/lab/approve'].includes(path) && method === 'POST') {
        let adapter;
        try { adapter = adapterFrom(await bodyOf(req)); }
        catch (error) { if (error instanceof HttpError) throw error; throw bad(error.message); }
        if (webURL(adapter.url).origin !== lab.origin || JSON.stringify(adapter.origins) !== JSON.stringify(lab.allowed)) throw bad('Open the adapter origin with the same supporting origins first');
        if (path.endsWith('/approve')) {
          lab.working = true;
          try {
            const approval = lab.approval;
            if (!approval || approval.expires <= Date.now() || approval.hash !== fingerprint(adapter) ||
                checks.some(([id]) => lab.results[id].state !== 'Passed')) throw bad('Complete all checks for this exact adapter first', 409);
            if (store.website(adapter.model)) throw bad('A website already registers that model ID', 409);
            const currentSession = await lab.context.storageState({ indexedDB: true });
            if (approval.sessionHash !== fingerprint(currentSession)) {
              invalidate(lab);
              throw bad('Browser storage changed. Run validation again.', 409);
            }
            const id = randomUUID();
            store.addWebsite(id, adapter.model, adapter, approval.session, Object.values(lab.results));
            invalidate(lab);
            store.event('website.approve', 'passed', null, id);
            return send(201, { id, model: adapter.model });
          } finally { lab.working = false; }
        }
        lab.approval = undefined;
        lab.results = freshChecks();
        lab.error = '';
        const job = new AbortController();
        lab.job = job;
        const signal = AbortSignal.any([job.signal, AbortSignal.timeout(config.timeout)]);
        void (async () => {
          try {
            const validated = await validate(engine, lab.page, adapter, signal, result => {
              lab.results[result.id] = { ...lab.results[result.id], ...result };
              if (Number.isFinite(result.ms)) store.event('validation.' + result.id, result.state.toLowerCase(), result.ms);
            });
            signal.throwIfAborted();
            const current = await lab.context.storageState({ indexedDB: true });
            if (fingerprint(current) !== fingerprint(validated.session)) throw new Error('Website storage changed during validation. Selectors passed, but the saved session must also match.');
            lab.cookies = validated.session.cookies.length;
            lab.approval = { hash: fingerprint(adapter), sessionHash: fingerprint(current), session: config.seal(validated.session), expires: Date.now() + 600000 };
          } catch (error) {
            lab.error = signal.aborted ? 'Validation cancelled or timed out' : error.name === 'TimeoutError' ? 'A browser check timed out' : error.message.slice(0, 200);
            for (const state of Object.values(lab.results)) if (['Pending', 'Running'].includes(state.state)) state.state = signal.aborted ? 'Cancelled' : 'Blocked';
          } finally { lab.job = undefined; }
        })().catch(error => console.error('Validation:', error.name));
        return send(202, pack(lab));
      }
      throw bad('Route not found', 404);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const status = error instanceof HttpError ? error.status : error instanceof TypeError && (error.code === 'ERR_INVALID_URL' || error.code === 'ERR_INVALID_ARG_TYPE') ? 400 : 500;
      if (status === 500) console.error('Request failed:', error.name);
      const message = error instanceof HttpError ? error.message : status === 400 ? 'Invalid input' : 'Request could not be completed';
      send(status, { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', code: error.code ?? 'server_error', param: error.param ?? null } });
    }
  });
  return {
    server, engine,
    async start() {
      await new Promise((ok, reject) => server.once('error', reject).listen(config.port, config.host, ok));
      if (config.port === 0) config.port = server.address().port;
      void engine.start().catch(error => console.error('Chromium startup:', error.name));
      return server.address();
    },
    async close() {
      clearInterval(timer);
      for (const session of sessions.values()) session.lab?.job?.abort();
      const closed = new Promise(ok => server.close(ok));
      await engine.close();
      await closed;
      store.close();
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const app = await createApp();
    const address = await app.start();
    console.log('Web2API listening on port ' + address.port);
    const stop = () => { void app.close().catch(error => { console.error('Shutdown:', error.name); process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error('Startup failed:', error.message);
    process.exitCode = 1;
  }
}
