import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { generate, selectModel } from './browser.mjs';
import { webURL } from './config.mjs';
import { timed } from './observability.mjs';

export class HttpError extends Error {
  constructor(status, message, code = 'invalid_request', param = null) {
    super(message);
    Object.assign(this, { status, code, param });
  }
}
const invalid = (message, param) => new HttpError(400, message, 'invalid_request', param);
const missing = () => new HttpError(404, 'The requested resource was not found', 'not_found');
const uuid = prefix => prefix + randomUUID().replaceAll('-', '');
const timestamp = () => Math.floor(Date.now() / 1000);

function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.length && content.every(part =>
    ['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string')) {
    return content.map(part => part.text).join('\n');
  }
  throw invalid('Only text messages are supported', 'input');
}

function normalizeMessages(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) throw invalid('Provide between 1 and 100 text messages', 'input');
  return input.map(message => {
    if (!['user', 'assistant', 'developer', 'system'].includes(message?.role) || message.type && message.type !== 'message') {
      throw invalid('Unsupported message role or type', 'input');
    }
    return { role: message.role, content: normalizeContent(message.content) };
  });
}
function requestOptions(body, chat) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('A JSON request object is required');
  const fields = chat ? ['model', 'messages', 'stream'] : ['model', 'input', 'instructions', 'stream', 'store', 'previous_response_id'];
  const unsupported = Object.keys(body).find(key => !fields.includes(key));
  if (unsupported) throw invalid('Unsupported parameter: ' + unsupported, unsupported);
  for (const key of ['stream', 'store']) if (body[key] !== undefined && typeof body[key] !== 'boolean') throw invalid('Expected a boolean', key);
  for (const key of ['model', 'instructions', 'previous_response_id']) if (body[key] !== undefined && typeof body[key] !== 'string') throw invalid('Expected a string', key);
  if (!body.model) throw invalid('A model is required', 'model');
  return normalizeMessages(chat ? body.messages : body.input);
}
function inputItem(message) {
  return { id: uuid('msg_'), type: 'message', status: 'completed', role: message.role,
    content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: message.content }] };
}
function asPrompt(messages) {
  return messages.length === 1 && messages[0].role === 'user' ? messages[0].content :
    messages.map(({ role, content }) => role + ':\n' + content).join('\n\n');
}

export class Queue {
  running = 0;
  pending = [];
  activeModels = new Set();
  constructor(limit, maxPending) {
    this.limit = limit;
    this.maxPending = maxPending;
  }
  schedule(key, signal, operation) {
    signal.throwIfAborted();
    if (this.pending.length >= this.maxPending) throw new HttpError(429, 'Request queue is full', 'rate_limit_exceeded');
    return new Promise((resolve, reject) => {
      const queued = { key, operation, resolve, reject, signal };
      queued.abort = () => {
        this.pending = this.pending.filter(item => item !== queued);
        reject(signal.reason);
        this.pump();
      };
      signal.addEventListener('abort', queued.abort, { once: true });
      this.pending.push(queued);
      this.pump();
    });
  }
  pump() {
    while (this.running < this.limit) {
      const index = this.pending.findIndex(item => !this.activeModels.has(item.key));
      if (index < 0) break;
      const [item] = this.pending.splice(index, 1);
      item.signal.removeEventListener('abort', item.abort);
      this.running++;
      this.activeModels.add(item.key);
      void Promise.resolve().then(item.operation).then(item.resolve, item.reject).finally(() => {
        this.activeModels.delete(item.key);
        this.running--;
        this.pump();
      });
    }
  }
}

export function gateway({ store, config, engine, queue }) {
  const cutoff = () => Date.now() - config.retention * 86400000;
  const modelObject = row => ({ id: row.model, object: 'model', created: Math.floor(row.created / 1000), owned_by: 'web2api' });

  return async function api({ path, method, owner, body, res, send, trace }) {
    if (method === 'GET' && path === '/v1/models') return send(200, { object: 'list', data: store.models().map(modelObject) });
    let matched = path.match(/^\/v1\/models\/(.+)$/);
    if (method === 'GET' && matched) {
      const row = store.website(decodeURIComponent(matched[1]));
      if (!row) throw missing();
      return send(200, modelObject({ ...row, model: row.requested_model }));
    }
    matched = path.match(/^\/v1\/responses\/(resp_[a-f0-9]+)(\/input_items)?$/);
    if (matched) {
      const [, id, items] = matched;
      const row = store.response(id, owner, cutoff());
      if (!row) throw missing();
      if (method === 'GET' && items) {
        const data = JSON.parse(row.input);
        return send(200, { object: 'list', data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: false });
      }
      if (method === 'GET') return send(200, JSON.parse(row.result));
      if (method === 'DELETE' && !items) {
        store.deleteResponse(id, owner);
        return send(200, { id, object: 'response', deleted: true });
      }
      throw missing();
    }
    const chat = path === '/v1/chat/completions';
    if (method !== 'POST' || !chat && path !== '/v1/responses') throw missing();
    const input = requestOptions(body, chat);
    trace('api.validated', { format: chat ? 'chat' : 'responses' });
    const row = store.website(body.model);
    if (!row) throw new HttpError(404, 'Model was not found', 'model_not_found', 'model');
    const previous = body.previous_response_id && store.response(body.previous_response_id, owner, cutoff());
    if (body.previous_response_id && (!previous || JSON.parse(previous.result).model !== body.model)) throw missing();
    const messages = [...(previous ? JSON.parse(previous.history) : []), ...input];
    const instructions = body.instructions ? [{ role: 'system', content: body.instructions }] : [];
    const prompt = asPrompt([...instructions, ...messages]);
    if (!prompt.trim() || prompt.length > 30000) throw invalid('Prompt must contain between 1 and 30000 characters', 'input');
    const inputItems = input.map(inputItem);
    const id = uuid(chat ? 'chatcmpl-' : 'resp_');
    const itemId = uuid('msg_');
    const created = timestamp();
    const stream = body.stream === true;
    const disconnected = new AbortController();
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(config.timeout)]);
    res.on('close', () => disconnected.abort());
    let sequence = 0;
    async function event(data, type) {
      signal.throwIfAborted();
      const chunk = (type ? 'event: ' + type + '\n' : '') + 'data: ' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n\n';
      if (!res.write(chunk)) await once(res, 'drain', { signal });
    }
    const emit = (type, payload) => event({ type, sequence_number: sequence++, ...payload }, type);
    const part = text => ({ type: 'output_text', text, annotations: [], logprobs: [] });
    const output = (status, content) => ({ id: itemId, type: 'message', role: 'assistant', status, content });
    const response = (status, items = [], error = null) => ({
      id, object: 'response', created_at: created, status, model: body.model, output: items,
      usage: null, error, incomplete_details: null, instructions: body.instructions ?? null,
      previous_response_id: body.previous_response_id ?? null, store: body.store !== false,
      metadata: {}, tools: [], tool_choice: 'none', parallel_tool_calls: false, text: { format: { type: 'text' } }
    });
    const completion = (object, choices) => ({ id, object, created, model: body.model, choices });
    const chunk = (delta, finish = null) => event(completion('chat.completion.chunk', [{ index: 0, delta, finish_reason: finish, logprobs: null }]));
    const position = { item_id: itemId, output_index: 0, content_index: 0 };
    const started = performance.now();
    let chunks = 0, bytes = 0;
    trace('api.queued', { queue_depth: queue.pending.length, active: queue.running });
    try {
      const answer = await queue.schedule(webURL(JSON.parse(row.adapter).url).origin, signal, async () => {
        signal.throwIfAborted();
        trace('api.dequeued', { duration_ms: Math.round(performance.now() - started), queue_depth: queue.pending.length });
        const adapter = JSON.parse(row.adapter);
        const context = await timed(trace, 'browser_context', () => engine.context(adapter.url, adapter.origins, config.unseal(row.session), trace));
        const stop = () => { void context.close().catch(error => console.error('Browser close:', error.name)); };
        signal.addEventListener('abort', stop, { once: true });
        try {
          signal.throwIfAborted();
          const page = await engine.page(context);
          const nav = await timed(trace, 'navigation', () => page.goto(adapter.url, { waitUntil: 'domcontentloaded' }));
          if (!nav?.ok() || webURL(page.url()).origin !== webURL(adapter.url).origin) throw new Error('Provider navigation failed');
          await page.locator('css=' + adapter.selectors.newChat).click();
          await page.locator('css=' + adapter.selectors.response).first().waitFor({ state: 'detached' });
          if (await page.locator('css=' + adapter.selectors.user).count()) throw new Error('Provider did not create an empty conversation');
          await timed(trace, 'select_model', () => selectModel(page, adapter, row.requested_label));
          if (stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
            if (chat) await chunk({ role: 'assistant' });
            else {
              await emit('response.created', { response: response('in_progress') });
              await emit('response.in_progress', { response: response('in_progress') });
              await emit('response.output_item.added', { output_index: 0, item: output('in_progress', []) });
              await emit('response.content_part.added', { ...position, part: part('') });
            }
          }
          return await generate(page, adapter, prompt, {
            signal, timeout: config.timeout,
            step: (phase, operation) => timed(trace, phase, operation),
            delta: async value => {
            if (++chunks === 1) trace('api.first_output', { duration_ms: Math.round(performance.now() - started) });
            bytes += Buffer.byteLength(value);
            if (stream && chat) await chunk({ content: value });
            if (stream && !chat) await emit('response.output_text.delta', { ...position, delta: value, logprobs: [] });
          } });
        } finally {
          signal.removeEventListener('abort', stop);
          await context.close();
        }
      });
      trace('api.generated', { chunks, bytes, duration_ms: Math.round(performance.now() - started) });
      const item = output('completed', [part(answer)]);
      const result = response('completed', [item]);
      if (!chat && body.store !== false) {
        store.addResponse(id, owner, result, inputItems, [...messages, { role: 'assistant', content: answer }]);
        trace('api.response_stored');
      }
      store.event(chat ? 'chat.completions' : 'responses', 'passed', Math.round(performance.now() - started), body.model);
      if (!stream) return send(200, chat ? completion('chat.completion', [{ index: 0, message: { role: 'assistant', content: answer, refusal: null }, finish_reason: 'stop', logprobs: null }]) : result);
      if (chat) {
        await chunk({}, 'stop');
        await event('[DONE]');
      } else {
        await emit('response.output_text.done', { ...position, text: answer, logprobs: [] });
        await emit('response.content_part.done', { ...position, part: part(answer) });
        await emit('response.output_item.done', { output_index: 0, item });
        await emit('response.completed', { response: result });
      }
      res.end();
    } catch (error) {
      store.event(chat ? 'chat.completions' : 'responses', 'failed', Math.round(performance.now() - started), error.name);
      trace('api.failed', { duration_ms: Math.round(performance.now() - started), error_type: error.name, reason: disconnected.signal.aborted ? 'disconnected' : signal.aborted ? 'deadline' : 'execution' }, 'warn');
      if (res.destroyed) return;
      const exposed = error instanceof HttpError ? error :
        new HttpError(signal.aborted ? 504 : 502, signal.aborted ? 'Browser request timed out' : 'Website execution failed. Check the integration and its selectors.', signal.aborted ? 'timeout' : 'provider_error');
      if (!res.headersSent) throw exposed;
      const failure = { code: exposed.code, message: exposed.message };
      if (res.writable) {
        const type = chat ? null : 'response.failed';
        const payload = chat ? { error: { ...failure, type: 'server_error', param: null } } :
          { type, sequence_number: sequence++, response: response('failed', [], failure) };
        if (type) res.write('event: ' + type + '\n');
        res.end('data: ' + JSON.stringify(payload) + '\n\n');
      }
    }
  };
}
