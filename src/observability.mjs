import { randomUUID } from 'node:crypto';

const ranks = { debug: 10, info: 20, warn: 30, error: 40 };
const routes = new Set([
  '/', '/health', '/ready', '/admin/me', '/admin/login', '/admin/logout', '/admin/health',
  '/admin/events', '/admin/logs', '/admin/metrics', '/admin/websites', '/admin/keys',
  '/admin/lab', '/admin/lab/open', '/admin/lab/action', '/admin/lab/discover', '/admin/lab/frame',
  '/admin/lab/validate', '/admin/lab/approve', '/admin/lab/stop', '/admin/lab/dialog',
  '/admin/lab/load', '/admin/lab/models', '/v1/models', '/v1/chat/completions', '/v1/responses'
]);

export function routeName(path) {
  if (routes.has(path)) return path;
  for (const [pattern, name] of [
    [/^\/admin\/websites\/[^/]+\/versions$/, '/admin/websites/:id/versions'],
    [/^\/admin\/websites\/[^/]+$/, '/admin/websites/:id'],
    [/^\/admin\/keys\/[^/]+$/, '/admin/keys/:id'],
    [/^\/v1\/models\/.+$/, '/v1/models/:id'],
    [/^\/v1\/responses\/[^/]+\/input_items$/, '/v1/responses/:id/input_items'],
    [/^\/v1\/responses\/[^/]+$/, '/v1/responses/:id']
  ]) if (pattern.test(path)) return name;
  return /^\/(?:assets\/|app\.js$|styles\.css$)/.test(path) ? 'asset' : 'unknown';
}

const numeric = new Set(['duration_ms', 'status', 'queue_depth', 'active', 'bytes', 'chunks', 'contexts',
  'memory_bytes', 'ttfb_ms', 'cpu_percent', 'pages', 'blocked', 'failed', 'requests', 'models', 'port']);
const categorical = new Set(['method', 'route', 'phase', 'check', 'outcome', 'reason', 'format', 'resource_type', 'error_type']);
const quiet = new Set(['asset', '/health', '/ready', '/admin/health', '/admin/lab', '/admin/lab/frame', '/admin/logs', '/admin/metrics']);
const safeCategory = /^[A-Za-z0-9_:/.-]{1,80}$/;

function fields(input) {
  return Object.fromEntries(Object.entries(input).flatMap(([key, value]) => {
    if (numeric.has(key) && Number.isFinite(value)) return [[key, value]];
    if (categorical.has(key) && typeof value === 'string' && safeCategory.test(value)) return [[key, value]];
    return [];
  }));
}

export function telemetry(store, config) {
  let dbWarningAt = 0;
  let closed = false;
  function emit(level, stage, requestId, data = {}) {
    if (closed || ranks[level] < ranks[config.logLevel]) return;
    const record = {
      time: Date.now(), level, stage, request_id: requestId ?? null, ...fields(data)
    };
    (level === 'error' ? console.error : console.log)(JSON.stringify(record));
    try {
      store.log(record);
    } catch (error) {
      if (Date.now() - dbWarningAt > 60000) {
        dbWarningAt = Date.now();
        console.error(JSON.stringify({ time: dbWarningAt, level: 'error', stage: 'logging.persistence_failed', error_type: error.name }));
      }
    }
  }
  function request(req, res, path) {
    const id = randomUUID();
    const route = routeName(path);
    const method = ['GET', 'POST', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH', 'PUT'].includes(req.method) ? req.method : 'OTHER';
    const level = quiet.has(route) ? 'debug' : 'info';
    const started = performance.now();
    const trace = (stage, data = {}, severity = level) => emit(severity, stage, id, { ...data, route, method });
    let completed = false;
    res.setHeader('X-Request-ID', id);
    trace('http.received');
    res.once('finish', () => {
      completed = true;
      const status = res.statusCode;
      trace('http.finished', { status, duration_ms: Math.round(performance.now() - started) }, status >= 500 ? 'error' : status >= 400 && !quiet.has(route) ? 'warn' : level);
    });
    res.once('close', () => {
      if (!completed) trace('http.disconnected', { duration_ms: Math.round(performance.now() - started) }, 'warn');
    });
    return { id, trace };
  }
  return { emit, request, close: () => { closed = true; } };
}

export function browserFailure(error) {
  const message = error.message || '';
  if (/executable (doesn.t exist|was not found)|ENOENT/i.test(message)) return 'chromium_missing';
  if (/sandbox|namespace|apparmor|operation not permitted/i.test(message)) return 'sandbox_denied';
  if (/missing dependencies|shared librar(y|ies)/i.test(message)) return 'missing_dependency';
  return 'startup_error';
}

export async function timed(trace, phase, run) {
  const started = performance.now();
  trace('operation.started', { phase }, 'debug');
  try {
    const result = await run();
    trace('operation.completed', { phase, duration_ms: Math.round(performance.now() - started) });
    return result;
  } catch (error) {
    trace('operation.failed', {
      phase, duration_ms: Math.round(performance.now() - started),
      error_type: error.name
    }, 'warn');
    throw error;
  }
}
