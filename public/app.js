const $ = id => document.getElementById(id);
const editor = $('adapter');
const starter = {
  url: '', model: '', modelLabel: '', models: [], origins: [],
  selectors: { input: '', send: '', user: '', response: '', generating: '', newChat: '', model: '', signedIn: '', modelMenu: '', modelOption: '' }
};
const pages = {
  lab: ['Integration Lab', 'Open an authorized website, configure its adapter, and verify the integration.'],
  overview: ['Overview', 'Monitor the service and registered integrations.'],
  websites: ['Websites', 'Manage integrations approved for API access.'],
  models: ['Models', 'View the models currently advertised by the API.'],
  sessions: ['Sessions', 'View verified sessions stored with registered integrations.'],
  scripts: ['Adapter versions', 'Compare approved revisions or open one in the lab for revalidation.'],
  keys: ['API Management', 'Create or revoke bearer keys for the OpenAI-compatible API.'],
  performance: ['Performance', 'Recent execution duration and service resource usage.'],
  diagnostics: ['Diagnostics', 'Review failed checks and execution errors.'],
  logs: ['Logs', 'Filter structured events and follow the full lifecycle for one request.'],
  settings: ['Settings', 'Manage the dashboard appearance and review the service address.']
};
let csrf, view = 'lab', lab = {}, labKey = '', validated, inspectMode, shownError, frameURL, etag;
let toastTimer, frameRequest, activeView = 0, interaction = Promise.resolve();
let editorInstance, editorModule, editorLoading, disposeDialog;
const formatted = value => JSON.stringify(value, null, 2);

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}
function toast(message, error = false) {
  $('toast').hidden = false;
  $('toast').textContent = message;
  $('toast').className = 'toast' + (error ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3600);
}
function log(message) {
  const console = $('console');
  const line = new Date().toLocaleTimeString() + '  ' + message;
  console.textContent = (console.textContent + '\n' + line).split('\n').slice(-60).join('\n');
  console.scrollTop = console.scrollHeight;
}
async function request(path, method = 'GET', body) {
  const headers = {};
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/admin/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== 'login') showLogin();
    throw new Error(result.error?.message ?? 'Request failed');
  }
  return result;
}
function showLogin() {
  csrf = undefined;
  $('shell').hidden = true;
  $('login').hidden = false;
  $('password').focus();
}
function showShell(value) {
  csrf = value;
  $('login').hidden = true;
  $('shell').hidden = false;
  switchView('lab');
  void refreshHealth();
  editorLoading ??= startEditor().catch(() => log('The advanced editor is unavailable. The JSON editor is active.'));
}
function whenClicked(id, callback) {
  $(id).addEventListener('click', () => {
    void Promise.resolve().then(callback).catch(error => toast(error.message, true));
  });
}
function edit(value) {
  if (value !== undefined) {
    editor.value = formatted(value);
    editorInstance?.set(editor.value);
  }
  const length = Math.min(700, editor.value.split('\n').length);
  $('line-numbers').textContent = Array.from({ length }, (_, index) => index + 1).join('\n');
  localStorage.setItem('web2api-draft', editor.value);
  updateApproval();
}
function parsed() {
  const value = JSON.parse(editor.value);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('The adapter must be a JSON object');
  return value;
}
function readDraft() {
  try { return parsed(); } catch { return structuredClone(starter); }
}
function updateApproval() {
  const available = lab.approved && validated === editor.value && !lab.busy;
  $('approve').disabled = !available;
  const note = $('approval-note');
  note.className = 'notice' + (lab.error ? ' error' : '');
  note.textContent = lab.error || (available ? 'All required checks passed. This website can be approved.' : lab.busy ? 'A browser operation is in progress.' : 'Complete all checks for this adapter to add the website.');
}
function redraw(next) {
  const key = JSON.stringify(next);
  lab = next;
  updateApproval();
  if (key === labKey) return;
  labKey = key;
  $('welcome').hidden = Boolean(lab.url);
  $('tabs').hidden = !lab.url;
  $('browser-dialog').hidden = !lab.dialog;
  $('dialog-message').textContent = lab.dialog ? 'Browser ' + lab.dialog : '';
  $('dialog-value').hidden = lab.dialog !== 'prompt';
  if (!lab.url) {
    $('frame').hidden = true;
    if (frameURL) URL.revokeObjectURL(frameURL);
    frameURL = undefined;
    etag = undefined;
  }
  $('cookie-count').textContent = lab.url ? lab.cookies : '—';
  $('session-state').textContent = lab.approved ? 'Verified' : lab.url ? 'Active' : 'Idle';
  $('script-state').textContent = lab.approved ? 'Validated' : lab.version ? 'v' + lab.version + ' · Draft' : 'Draft';
  $('validate').disabled = !lab.url || lab.busy;
  $('stop').hidden = !lab.busy;
  $('view-trace').hidden = !lab.requestId;
  $('discover-models').disabled = !lab.url || lab.busy;
  $('approve').textContent = lab.websiteId ? 'Approve version' : '＋ Add Website';
  for (const id of ['discover', 'inspect']) $(id).disabled = !lab.url || lab.busy;
  for (const button of document.querySelectorAll('[data-action]')) if (!button.closest('#tabs')) button.disabled = !lab.url || lab.busy;
  if (lab.error && lab.error !== shownError) log(lab.error);
  shownError = lab.error;
  const checks = $('checks');
  checks.replaceChildren(...(lab.checks ?? []).map(check => {
    const row = node('li');
    const status = check.state.toLowerCase();
    row.append(node('span', status === 'passed' ? '✓' : status === 'failed' ? '×' : '○', 'check-icon ' + status),
      node('span', check.label), node('span', check.state, 'pill ' + status));
    if (check.message || Number.isFinite(check.ms)) row.title = [check.message, Number.isFinite(check.ms) ? check.ms + ' ms' : ''].filter(Boolean).join(' · ');
    return row;
  }));
  const tabs = $('tabs');
  tabs.replaceChildren(...(lab.tabs ?? []).map(({ url, active }, index) => {
    const label = url === 'about:blank' ? 'New tab' : new URL(url).hostname || url;
    const button = node('button', label);
    if (active) button.setAttribute('aria-current', 'page');
    button.title = url;
    button.addEventListener('click', () => act('tab', { value: index }));
    return button;
  }));
  if (lab.url) {
    for (const [label, action, title] of [['+', 'new-tab', 'New tab'], ['×', 'close-tab', 'Close tab']]) {
      const button = node('button', label, 'quiet');
      button.title = title;
      button.setAttribute('aria-label', title);
      button.disabled = lab.busy || action === 'close-tab' && lab.tabs.length < 2;
      button.addEventListener('click', () => act(action));
      tabs.append(button);
    }
  }
}
function act(action, details = {}) {
  interaction = interaction.then(async () => {
    if (!csrf || !lab.url || view !== 'lab') return;
    const result = await request('lab/action', 'POST', { action, ...details });
    if (action === 'inspect') {
      $('selector-value').textContent = result?.selector ?? '';
      $('inspector-result').hidden = !result;
    } else {
      redraw({ ...result, busy: false });
      if (['back', 'forward', 'reload', 'tab', 'close-tab'].includes(action) && result.url !== 'about:blank') $('address').value = result.url;
    }
  }).catch(error => toast(error.message, true));
}
async function pollLab() {
  if (!csrf || view !== 'lab' || document.hidden) return;
  const next = await request('lab');
  if (view === 'lab') redraw(next);
}
async function pollFrame() {
  if (!csrf || view !== 'lab' || !lab.url || document.hidden || frameRequest) return;
  frameRequest = true;
  try {
    const response = await fetch('/admin/lab/frame', { headers: etag ? { 'If-None-Match': etag } : {} });
    if (response.status === 200 && lab.url && csrf && view === 'lab') {
      const next = URL.createObjectURL(await response.blob());
      $('frame').src = next;
      $('frame').hidden = false;
      if (frameURL) URL.revokeObjectURL(frameURL);
      frameURL = next;
      etag = response.headers.get('etag');
    }
  } finally { frameRequest = false; }
}
const megabytes = known => Math.round(known / 1048576) + ' MB';
const clock = value => new Date(value).toLocaleString();
async function refreshHealth() {
  if (!csrf || document.hidden) return;
  try {
    const status = await request('health');
    $('statusbar').replaceChildren(node('span', 'Web2API v' + status.version), node('span', '● Server healthy', 'ok'),
      node('span', status.chromium ? 'Chromium ready' : 'Chromium starting'),
      node('span', 'Contexts ' + status.contexts), node('span', 'Running ' + status.tasks), node('span', 'Queued ' + status.queued),
      node('span', 'CPU ' + status.cpu + '%'), node('span', 'RAM ' + megabytes(status.ram)),
      node('span', 'Uptime ' + Math.floor(status.uptime / 60) + 'm ' + Math.floor(status.uptime % 60) + 's'));
  } catch (error) {
    $('statusbar').textContent = error.message;
  }
}
function switchView(next) {
  view = next;
  const run = ++activeView;
  const [title, description] = pages[next];
  $('page-title').textContent = title;
  $('page-description').textContent = description;
  document.title = 'Web2API · ' + title;
  $('workspace').hidden = next !== 'lab';
  $('admin-view').hidden = next === 'lab';
  document.querySelectorAll('[data-view]').forEach(button => {
    if (button.dataset.view === next) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (next === 'lab') void pollLab().catch(error => log(error.message));
  else {
    $('admin-view').replaceChildren(node('p', 'Loading…', 'notice'));
    void viewContent(next).then(children => {
      if (run === activeView) $('admin-view').replaceChildren(...children);
    }).catch(error => {
      if (run === activeView) $('admin-view').replaceChildren(node('p', error.message, 'notice error'));
    });
  }
}
function panel(children) {
  const section = node('section', undefined, 'panel admin-panel');
  section.append(...children);
  return section;
}
function table(headers, rows, empty) {
  if (!rows.length) return panel([node('p', empty, 'empty-admin')]);
  const element = node('table');
  const head = element.createTHead().insertRow();
  for (const title of headers) head.append(node('th', title));
  const body = element.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) {
      const td = tr.insertCell();
      td.append(value instanceof Node ? value : String(value ?? '—'));
    }
  }
  const scroll = node('div', undefined, 'table-scroll');
  scroll.append(element);
  return panel([scroll]);
}
function button(label, operation) {
  const result = node('button', label);
  result.type = 'button';
  result.addEventListener('click', () => {
    void Promise.resolve().then(operation).catch(error => toast(error.message, true));
  });
  return result;
}
async function copy(value) {
  await navigator.clipboard.writeText(value);
  toast('Copied to clipboard');
}
function metric(label, number) {
  const metric = node('div', undefined, 'panel metric');
  metric.append(node('small', label), node('strong', number));
  return metric;
}
async function viewContent(next) {
  if (['websites', 'models', 'sessions', 'scripts'].includes(next)) {
    const sites = await request('websites');
    if (next === 'models') return [table(['Model ID', 'Website label', 'Registered'], sites.map(site =>
      [{ id: site.model, label: site.adapter.modelLabel }, ...(site.adapter.models || [])].map(model =>
        [model.id, model.label, clock(site.created)] )).flat(), 'No models registered. Approve an integration first.')];
    if (next === 'sessions') return [table(['Model', 'Verified session', 'Approved'], sites.map(site =>
      [site.model, site.validation.find(check => check.id === 'session')?.state ?? 'Unknown', clock(site.created)]), 'No website sessions saved.')];
    if (next === 'scripts') return [table(['Website', 'Active revision', 'Actions'], sites.map(site =>
      [site.adapter.url, 'v' + site.version, button('Version history', () => showVersions(site))]), 'No approved adapters.')];
    return [table(['Website', 'Models', 'Approved', 'Actions'], sites.map(site => {
      const actions = node('div', undefined, 'actions');
      actions.append(button('Open in lab', () => loadWebsite(site)), button('Remove', async () => {
        if (!confirm('Remove this website, its versions and saved session?')) return;
        await request('websites/' + site.id, 'DELETE');
        switchView('websites');
      }));
      return [site.adapter.url, [site.model, ...(site.adapter.models || []).map(model => model.id)].join(', '), clock(site.created), actions];
    }), 'No websites registered.')];
  }
  if (next === 'keys') {
    const [health, keys] = await Promise.all([request('health'), request('keys')]);
    const secret = node('code');
    const secretPanel = panel([node('p', 'Copy this key now. The secret is displayed once.'), secret, button('Copy key', () => copy(secret.textContent))]);
    secretPanel.hidden = true;
    const form = node('form');
    const name = node('input');
    name.placeholder = 'Key name';
    name.setAttribute('aria-label', 'Key name');
    name.required = true;
    name.maxLength = 100;
    const submit = node('button', 'Create API key', 'primary');
    submit.type = 'submit';
    form.append(name, submit);
    const list = node('div');
    function showKeys(items) {
      list.replaceChildren(table(['Name', 'Created', 'Status', 'Actions'], items.map(key => [
        key.name, clock(key.created), key.revoked ? 'Revoked' : 'Active', key.revoked ? '—' : button('Revoke', async () => {
          if (!confirm('Revoke this API key?')) return;
          await request('keys/' + key.id, 'DELETE');
          showKeys(await request('keys'));
        })
      ]), 'No API keys have been created.'));
    }
    showKeys(keys);
    form.addEventListener('submit', event => {
      event.preventDefault();
      submit.disabled = true;
      void request('keys', 'POST', { name: name.value }).then(async result => {
        secretPanel.hidden = false;
        secret.textContent = result.key;
        form.reset();
        showKeys(await request('keys'));
      }).catch(error => toast(error.message, true)).finally(() => { submit.disabled = false; });
    });
    const address = node('p', 'API base URL');
    address.append(node('code', '  ' + health.baseURL));
    return [panel([address, form]), secretPanel, list, await playground()];
  }
  if (next === 'logs' || next === 'diagnostics') return logView(next === 'diagnostics');
  if (next === 'performance') return performanceView();
  const health = await request('health');
  if (next === 'settings') {
    return [panel([node('h2', 'Appearance'), button('Toggle light or dark theme', theme)]),
      panel([node('h2', 'Service'), node('p', 'API address ' + health.baseURL), node('p', 'Version ' + health.version)])];
  }
  const [sites, events] = await Promise.all([request('websites'), request('events')]);
  const metrics = node('div', undefined, 'metrics');
  metrics.append(metric('Registered models', sites.length), metric('Browser contexts', health.contexts),
    metric('Active requests', health.tasks), metric('Server RAM', megabytes(health.ram)));
  return [metrics, table(['Recent activity', 'Outcome', 'Time'], events.slice(0, 10).map(row =>
    [row.kind, row.outcome, clock(row.time)]), 'No recent activity.')];
}
async function playground() {
  const websites = await request('websites');
  const controls = node('form', undefined, 'playground');
  const model = node('select');
  const format = node('select');
  model.setAttribute('aria-label', 'Playground model');
  format.setAttribute('aria-label', 'Playground API format');
  for (const site of websites) {
    for (const id of [site.model, ...(site.adapter.models || []).map(model => model.id)]) model.append(node('option', id));
  }
  for (const [label, value] of [['Responses', 'responses'], ['Chat Completions', 'chat/completions']]) {
    const option = node('option', label);
    option.value = value;
    format.append(option);
  }
  const key = node('input');
  key.type = 'password';
  key.placeholder = 'API bearer key';
  key.required = true;
  key.autocomplete = 'off';
  key.setAttribute('aria-label', 'Playground API key');
  const prompt = node('textarea');
  prompt.placeholder = 'Enter a text prompt';
  prompt.setAttribute('aria-label', 'Playground prompt');
  prompt.required = true;
  prompt.maxLength = 30000;
  const streamLabel = node('label', 'Stream');
  const stream = node('input');
  stream.type = 'checkbox';
  stream.checked = true;
  streamLabel.prepend(stream);
  const output = node('pre', undefined, 'console-body playground-output');
  output.hidden = true;
  const status = node('p', undefined, 'subtle');
  status.setAttribute('role', 'status');
  const submit = node('button', 'Send request', 'primary');
  submit.disabled = !websites.length;
  let controller;
  const cancel = button('Cancel', () => controller?.abort());
  cancel.hidden = true;
  const trace = button('View trace', () => showTrace(trace.dataset.id));
  trace.hidden = true;
  controls.append(model, format, key, prompt, streamLabel, submit, cancel, trace);
  controls.addEventListener('submit', event => {
    event.preventDefault();
    if (controller) return;
    controller = new AbortController();
    const active = controller;
    const token = key.value.trim();
    key.value = '';
    submit.disabled = true;
    cancel.hidden = false;
    trace.hidden = true;
    status.textContent = 'Sending request…';
    output.textContent = '';
    output.hidden = false;
    const chat = format.value === 'chat/completions';
    const body = { model: model.value, stream: stream.checked, ...(chat ?
      { messages: [{ role: 'user', content: prompt.value }] } : { input: prompt.value, store: false }) };
    void (async () => {
      const result = await fetch('/v1/' + format.value, {
        method: 'POST', signal: active.signal, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const id = result.headers.get('X-Request-ID');
      if (id) { trace.dataset.id = id; trace.hidden = false; }
      if (!result.ok || !body.stream) {
        const response = await result.json();
        if (!result.ok) throw new Error(response.error?.message || 'Gateway request failed');
        output.textContent = chat ? response.choices[0].message.content :
          response.output.flatMap(item => item.content).map(part => part.text).join('');
      } else {
        const chunks = result.body.pipeThrough(new TextDecoderStream());
        let pending = '', finished = false;
        for await (const chunk of chunks) {
          pending += chunk;
          const frames = pending.split('\n\n');
          pending = frames.pop();
          for (const frame of frames) {
            const payload = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6);
            if (!payload) continue;
            if (payload === '[DONE]') { finished = true; continue; }
            const value = JSON.parse(payload);
            if (value.error || ['response.failed', 'response.incomplete'].includes(value.type)) {
              throw new Error(value.error?.message || value.response?.error?.message || 'Gateway stream failed');
            }
            if (value.type === 'response.completed') finished = true;
            const delta = chat ? value.choices?.[0]?.delta?.content : value.type === 'response.output_text.delta' ? value.delta : '';
            if (delta) output.append(delta);
          }
        }
        if (!finished) throw new Error('Stream ended before completion');
      }
      status.textContent = 'Request completed';
    })().catch(error => {
      status.textContent = active.signal.aborted ? 'Request cancelled' : error.message;
    }).finally(() => {
      controller = undefined;
      submit.disabled = false;
      cancel.hidden = true;
    });
  });
  return panel([node('h2', 'API playground'), websites.length ? controls :
    node('p', 'Register a website to send a request from the playground.', 'empty-admin'), status, output]);
}

function openDialog(title, contents, cleanup) {
  disposeDialog?.();
  disposeDialog = cleanup;
  $('detail-title').textContent = title;
  $('detail-body').replaceChildren(...contents);
  if (!$('detail-dialog').open) $('detail-dialog').showModal();
}
$('detail-dialog').addEventListener('close', () => {
  disposeDialog?.();
  disposeDialog = undefined;
  $('detail-body').replaceChildren();
});

async function loadWebsite(site, revision = site.adapter) {
  const result = await request('lab/load', 'POST', { id: site.id });
  if ($('detail-dialog').open) $('detail-dialog').close();
  validated = undefined;
  $('address').value = revision.url;
  edit(revision);
  redraw(result);
  switchView('lab');
  log('Loaded adapter draft for ' + site.model);
}
async function showVersions(site) {
  const history = await request('websites/' + site.id + '/versions');
  openDialog('Version history', [table(['Version', 'Approved', 'Actions'], history.map(revision => {
    const actions = node('div', undefined, 'actions');
    actions.append(button('Compare', () => {
      const host = node('div', undefined, 'diff-host');
      const heading = node('p', 'Previous v' + revision.version + ' · Active v' + site.version, 'subtle');
      if (editorModule) {
        openDialog('Compare adapter revisions', [heading, host]);
        disposeDialog = editorModule.diff(host, formatted(revision.adapter), formatted(site.adapter));
      } else {
        host.append(node('pre', formatted(revision.adapter)), node('pre', formatted(site.adapter)));
        openDialog('Compare adapter revisions', [heading, host]);
      }
    }), button('Open as draft', () => loadWebsite(site, revision.adapter)));
    return ['v' + revision.version, clock(revision.created), actions];
  }), 'No versions.')]);
}

function logParams(requestId, level, before) {
  const search = new URLSearchParams();
  if (requestId) search.set('request_id', requestId);
  if (level) search.set('level', level);
  if (before) search.set('before', before);
  return 'logs?' + search;
}
function eventStatus(event) {
  return [event.data.phase || event.data.check, event.data.outcome, event.data.reason, event.data.status,
    Number.isFinite(event.data.duration_ms) ? event.data.duration_ms + ' ms' : undefined].filter(Boolean).join(' · ');
}
async function showTrace(id) {
  if (!id) return;
  const { data } = await request(logParams(id));
  const controls = node('div', undefined, 'actions trace-controls');
  controls.append(node('code', id), button('Copy request ID', () => copy(id)),
    button('Download JSON', () => {
      const url = URL.createObjectURL(new Blob([formatted(data.slice().reverse())], { type: 'application/json' }));
      const link = node('a');
      link.href = url;
      link.download = 'web2api-trace-' + id + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
  const origin = data.at(-1)?.time;
  const timeline = node('ol', undefined, 'timeline');
  for (const event of data.slice().reverse()) {
    const item = node('li');
    const details = node('details');
    details.append(node('summary', event.stage + (eventStatus(event) ? ' · ' + eventStatus(event) : '')),
      node('pre', formatted(event)));
    item.append(node('small', '+' + (event.time - origin) + ' ms'), details);
    timeline.append(item);
  }
  openDialog('Request timeline', [controls, data.length ? timeline : node('p', 'No retained events for this request.')]);
}

async function logView(failures) {
  const controls = node('form', undefined, 'log-filters');
  const traceId = node('input');
  traceId.placeholder = 'Filter by request ID';
  traceId.setAttribute('aria-label', 'Request ID');
  const severity = node('select');
  severity.setAttribute('aria-label', 'Severity');
  for (const value of ['All levels', 'debug', 'info', 'warn', 'error']) severity.append(node('option', value));
  severity.options[0].value = '';
  if (failures) severity.value = 'warn';
  const refresh = node('button', 'Apply filters', 'primary');
  controls.append(traceId, severity, refresh);
  const items = node('div');
  const paging = node('div', undefined, 'actions');
  let next, displayed = [], sequence = 0;
  const more = button('Load older events', () => load(true));
  paging.append(more);
  async function load(append = false) {
    const current = ++sequence;
    const result = await request(logParams(traceId.value.trim(), severity.value, append ? next : null));
    if (current !== sequence) return;
    next = result.next;
    displayed = append ? [...displayed, ...result.data] : result.data;
    items.replaceChildren(table(['Time', 'Level', 'Event', 'Details', 'Request'], displayed.map(event => [
      clock(event.time), node('span', event.level, 'pill severity-' + event.level), event.stage, eventStatus(event),
      event.request_id ? button('Trace', () => showTrace(event.request_id)) : '—'
    ]), 'No matching retained events.'));
    more.hidden = !next;
  }
  controls.addEventListener('submit', event => { event.preventDefault(); void load().catch(error => toast(error.message, true)); });
  await load();
  return [panel([controls, items, paging])];
}

function resourceChart(title, unit, field, convert, rows) {
  const graph = node('canvas', undefined, 'chart-canvas');
  graph.setAttribute('role', 'img');
  const section = panel([node('h2', title), graph]);
  const values = rows.map(row => convert(row[field]));
  graph.setAttribute('aria-label', title + '. Range ' + Math.min(...values).toFixed(1) + ' to ' + Math.max(...values).toFixed(1) + ' ' + unit);
  function paint() {
    if (!graph.isConnected) return;
    const width = Math.max(100, graph.clientWidth), height = 152;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    graph.width = width * ratio;
    graph.height = height * ratio;
    const context = graph.getContext('2d');
    context.scale(ratio, ratio);
    const colors = getComputedStyle(document.documentElement);
    const blue = colors.getPropertyValue('--blue').trim();
    context.font = '12px system-ui';
    const max = Math.max(1, ...values);
    const left = 54, top = 14, bottom = 121, right = width - 14;
    for (let tick = 0; tick <= 3; tick++) {
      const y = top + (bottom - top) * tick / 3;
      context.strokeStyle = colors.getPropertyValue('--line').trim();
      context.beginPath();
      context.moveTo(left, y);
      context.lineTo(right, y);
      context.stroke();
      context.fillStyle = colors.getPropertyValue('--muted').trim();
      context.fillText((max * (1 - tick / 3)).toFixed(1) + unit, 2, y + 4);
    }
    const first = rows[0].time, elapsed = Math.max(1, rows.at(-1).time - first);
    context.strokeStyle = blue;
    context.fillStyle = blue;
    context.lineWidth = 2;
    context.beginPath();
    for (const [index, row] of rows.entries()) {
      const x = left + (right - left) * (row.time - first) / elapsed;
      const y = bottom - (bottom - top) * values[index] / max;
      if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
      if (rows.length === 1) context.fillRect(x - 2, y - 2, 4, 4);
    }
    context.stroke();
  }
  requestAnimationFrame(paint);
  setTimeout(paint, 80);
  return section;
}

async function performanceView() {
  const select = node('select');
  select.setAttribute('aria-label', 'History range');
  for (const [value, label] of [['1h', 'Last hour'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days']]) {
    const option = node('option', label);
    option.value = value;
    select.append(option);
  }
  select.value = '24h';
  const [health, events] = await Promise.all([request('health'), request('events')]);
  const summary = node('div', undefined, 'metrics');
  summary.append(metric('Server CPU', health.cpu + '%'), metric('Server RSS', megabytes(health.ram)),
    metric('Open contexts', health.contexts), metric('Requests queued', health.queued));
  const charts = node('div', undefined, 'chart-grid');
  let sequence = 0;
  async function load() {
    const current = ++sequence;
    const rows = await request('metrics?range=' + select.value);
    if (current !== sequence) return;
    charts.replaceChildren(...(rows.length ? [
      resourceChart('Server CPU', '%', 'cpu', value => value, rows),
      resourceChart('Server resident memory', ' MB', 'rss', value => value / 1048576, rows),
      resourceChart('Open browser contexts', '', 'contexts', value => value, rows),
      resourceChart('Queue depth', '', 'queued', value => value, rows)
    ] : [panel([node('p', 'No resource samples in this interval.')])]));
  }
  select.addEventListener('change', () => { void load().catch(error => toast(error.message, true)); });
  await load();
  return [summary, panel([select]), charts, table(['Recent operation', 'Outcome', 'Duration'], events
    .filter(row => Number.isFinite(row.ms)).map(row => [row.kind, row.outcome, row.ms + ' ms']), 'No operations measured.')];
}

function theme() {
  const name = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = name;
  editorModule?.theme(name === 'dark');
  if (view === 'performance') switchView('performance');
  localStorage.setItem('web2api-theme', name);
}

document.documentElement.dataset.theme = localStorage.getItem('web2api-theme') || 'light';
editor.value = localStorage.getItem('web2api-draft') || JSON.stringify(starter, null, 2);
edit();
editor.addEventListener('input', () => edit());
async function startEditor() {
  const bundle = await import('/assets/monaco.js');
  const sheet = node('link');
  sheet.rel = 'stylesheet';
  sheet.href = '/assets/monaco.css';
  await new Promise((resolve, reject) => {
    sheet.onload = resolve;
    sheet.onerror = reject;
    document.head.append(sheet);
  });
  const host = $('monaco-editor');
  bundle.theme(document.documentElement.dataset.theme === 'dark');
  host.hidden = false;
  try {
    editorInstance = bundle.attach(host, editor.value, value => {
      editor.value = value;
      edit();
    }, () => $('validate').click(), () => $('format').click());
    editorModule = bundle;
    editor.parentElement.hidden = true;
  } catch (error) {
    host.hidden = true;
    throw error;
  }
}
editor.addEventListener('scroll', () => { $('line-numbers').scrollTop = editor.scrollTop; });
$('nav').addEventListener('click', event => {
  const target = event.target.closest('[data-view]');
  if (target) switchView(target.dataset.view);
});
$('login-form').addEventListener('submit', event => {
  event.preventDefault();
  const submit = event.target.querySelector('button[type=submit]');
  submit.disabled = true;
  submit.textContent = 'Signing in…';
  $('login-error').hidden = true;
  void request('login', 'POST', { password: $('password').value }).then(result => {
    $('password').value = '';
    showShell(result.csrf);
  }).catch(error => {
    $('login-error').textContent = error.message;
    $('login-error').hidden = false;
  }).finally(() => { submit.disabled = false; submit.textContent = 'Sign in'; });
});
$('address-form').addEventListener('submit', event => {
  event.preventDefault();
  const submit = event.target.querySelector('button[type=submit]');
  const url = $('address').value;
  const adapter = readDraft();
  submit.disabled = true;
  submit.textContent = 'Opening…';
  void request('lab/open', 'POST', { url, origins: adapter.origins }).then(result => {
    validated = undefined;
    adapter.url = url;
    edit(adapter);
    redraw(result);
    log('Opened ' + result.url);
  }).catch(error => { log(error.message); toast(error.message, true); }).finally(() => {
    submit.disabled = false;
    submit.textContent = 'Open';
  });
});
for (const control of document.querySelectorAll('[data-action]')) control.addEventListener('click', () => act(control.dataset.action));
$('frame').addEventListener('click', event => {
  const rect = $('frame').getBoundingClientRect();
  const scale = Math.min(rect.width / 1000, rect.height / 600);
  const x = (event.clientX - rect.x - (rect.width - 1000 * scale) / 2) / scale;
  const y = (event.clientY - rect.y - (rect.height - 600 * scale) / 2) / scale;
  if (x < 0 || x > 1000 || y < 0 || y > 600) return;
  $('preview').focus();
  act(inspectMode ? 'inspect' : 'click', { x, y });
  inspectMode = false;
  $('inspect').setAttribute('aria-pressed', 'false');
});
let wheelAt = 0;
$('preview').addEventListener('wheel', event => {
  if (!lab.url) return;
  event.preventDefault();
  if (performance.now() - wheelAt < 120) return;
  wheelAt = performance.now();
  act('scroll', { value: event.deltaY });
}, { passive: false });
$('preview').addEventListener('paste', event => {
  event.preventDefault();
  act('type', { value: event.clipboardData.getData('text') });
});
$('preview').addEventListener('keydown', event => {
  if (!lab.url || event.metaKey || event.altKey || event.ctrlKey && event.key !== 'a') return;
  if (event.key === 'Tab' && event.shiftKey) return;
  if (event.ctrlKey && event.key === 'a') act('key', { value: 'Control+a' });
  else if (event.key.length === 1) act('type', { value: event.key });
  else if (/^(Backspace|Delete|Enter|Escape|Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/.test(event.key)) act('key', { value: event.key });
  else return;
  event.preventDefault();
});
whenClicked('validate', async () => {
  const value = parsed();
  validated = editor.value;
  redraw(await request('lab/validate', 'POST', value));
  log('Validation started.');
});
whenClicked('stop', () => request('lab/stop', 'POST'));
whenClicked('approve', async () => {
  const result = await request('lab/approve', 'POST', parsed());
  log('Approved ' + result.model + ' · version ' + result.version);
  toast('Website approved');
  await pollLab();
});
whenClicked('discover', async () => {
  const fields = await request('lab/discover');
  const adapter = parsed();
  adapter.selectors ??= {};
  for (const [key, candidates] of Object.entries(fields)) {
    if (!adapter.selectors[key] && candidates.length) adapter.selectors[key] = candidates[0].selector;
  }
  edit(adapter);
  log('Selector candidates\n' + JSON.stringify(fields, null, 2));
});
whenClicked('discover-models', async () => {
  const draft = parsed();
  const result = await request('lab/models', 'POST', { selectors: draft.selectors });
  await pollLab();
  const choices = result.labels.map(label => {
    const row = node('div', undefined, 'choice-row');
    row.append(node('span', label), button(label === result.selected ? 'Use as primary' : 'Add model', () => {
      const current = parsed();
      if (label === result.selected) current.modelLabel = label;
      else {
        current.models ??= [];
        if (current.modelLabel === label || current.models.some(item => item.label === label)) return toast('Model is already in the draft');
        if (current.models.length >= 7) throw new Error('The adapter has seven additional models');
        const base = label.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[-.]+$/g, '').slice(0, 70) || 'model';
        let id = base, index = 2;
        while (id === current.model || current.models.some(model => model.id === id)) id = base + '-' + index++;
        current.models.push({ id, label });
      }
      edit(current);
      toast('Model added to the draft');
    }));
    return row;
  });
  openDialog('Discovered models', choices.length ? choices : [node('p', 'No model labels found.')]);
});
whenClicked('inspect', () => {
  inspectMode = !inspectMode;
  $('inspect').setAttribute('aria-pressed', String(inspectMode));
  if (inspectMode) toast('Click an element in the browser preview');
});
whenClicked('format', () => edit(parsed()));
whenClicked('prompt', () => {
  const source = parsed();
  const url = new URL(source.url);
  const checks = (lab.checks ?? []).map(({ id, state }) => ({ id, state }));
  const safe = { origin: url.origin, model: source.model, modelLabel: source.modelLabel, models: source.models, selectors: source.selectors };
  return copy('Help repair this Web2API declarative adapter. Return JSON with url, model, modelLabel, origins, and CSS selectors for input, send, user, response, generating, newChat, model, and optional signedIn. The generation selector must remain visible while text is being appended. Verify selectors with the DOM before use.\n\n' + JSON.stringify({ adapter: safe, checks }, null, 2));
});
whenClicked('copy-selector', () => copy($('selector-value').textContent));
whenClicked('view-trace', () => showTrace(lab.requestId));
whenClicked('clear-console', () => { $('console').textContent = ''; });
whenClicked('focus-address', () => $('address').focus());
whenClicked('dialog-accept', () => request('lab/dialog', 'POST', { accept: true, text: $('dialog-value').value }).then(redraw));
whenClicked('dialog-dismiss', () => request('lab/dialog', 'POST', { accept: false }).then(redraw));
whenClicked('fullscreen', () => document.fullscreenElement ? document.exitFullscreen() : $('browser-panel').requestFullscreen());
whenClicked('show-password', () => {
  const password = $('password');
  password.type = password.type === 'password' ? 'text' : 'password';
  $('show-password').textContent = password.type === 'password' ? 'Show' : 'Hide';
});
whenClicked('theme', theme);
whenClicked('logout', async () => {
  await request('logout', 'POST');
  redraw({});
  validated = undefined;
  showLogin();
});
request('me').then(value => showShell(value.csrf)).catch(showLogin);
setInterval(() => { void pollLab().catch(error => { if (csrf) log(error.message); }); }, 850);
setInterval(() => { void pollFrame().catch(error => log(error.message)); }, 300);
setInterval(() => { void refreshHealth(); }, 5000);
