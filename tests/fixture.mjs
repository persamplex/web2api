import http from 'node:http';

const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Relay Chat Fixture</title>
<style>
*{box-sizing:border-box}body{margin:0;color:#153342;background:#f7faf9;font:16px/1.5 system-ui,sans-serif}
header{height:65px;background:#fff;border-bottom:1px solid #dce8e7;display:flex;align-items:center;padding:0 28px;gap:14px}
mark{background:#087d70;color:#fff;border-radius:10px;padding:4px 11px;font-size:23px}
header span{margin-left:auto;background:#e6f4f0;border-radius:20px;padding:5px 13px;color:#116256;font-size:13px}
main{width:min(720px,92%);margin:65px auto 0} h1{font-size:38px;letter-spacing:-.05em;margin:0} p{color:#4b6a72;margin:4px 0 23px}
button{border:1px solid #cce0df;border-radius:9px;background:#fff;color:#25464c;padding:9px 13px;font:inherit;cursor:pointer}
textarea{width:100%;height:78px;border:1px solid #cce0df;border-radius:12px;padding:13px;resize:none;font:inherit}
form>button{margin-top:7px;background:#067b6d;color:#fff;border-color:#067b6d}
#messages:not(:empty){border-radius:8px;background:#e6f4f0;margin:0 0 15px;padding:11px 15px}
article{white-space:pre-wrap}[data-role=assistant]{font-weight:650;margin-top:8px} main>button{float:right}
</style><header><mark>R</mark><strong>Relay Chat</strong><label>Model <select id="model" aria-label="Model"><option>Relay Echo</option><option>Relay Plus</option></select></label></header>
<main><button type="button" aria-label="New conversation" id="new">New conversation</button><h1>Relay Chat</h1>
<p>Local integration fixture for message and streaming tests.</p>
<div id="messages" role="log"></div><div id="generating" hidden aria-live="polite">Generating…</div>
<form><textarea aria-label="Enter a message" id="input" placeholder="Enter a message"></textarea><button type="submit" id="send">Send</button></form>
</main><script src="/fixture.js"></script></html>`;

const script = `
const messages = document.querySelector('#messages');
const input = document.querySelector('#input');
const generating = document.querySelector('#generating');
document.querySelector('#new').onclick = () => { messages.replaceChildren(); input.value = ''; };
document.querySelector('form').onsubmit = async event => {
  event.preventDefault();
  if (generating.hidden === false || !input.value) return;
  const message = document.createElement('article');
  message.dataset.role = 'user';
  message.textContent = input.value;
  const answer = document.createElement('article');
  answer.dataset.role = 'assistant';
  input.value = '';
  messages.append(message, answer);
  generating.hidden = false;
  const chunks = [document.querySelector('#model').value === 'Relay Plus' ? 'Plus' : 'Fixture', ' reply', ' received.'];
  for (const chunk of chunks) {
    await new Promise(resolve => setTimeout(resolve, 270));
    answer.textContent += chunk;
  }
  generating.hidden = true;
};
`;

export async function fixture() {
  const server = http.createServer((request, response) => {
    if (request.url === '/fixture.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
    if (request.url === '/redirect') return response.writeHead(302, { Location: 'http://127.0.0.2:' + server.address().port }).end();
    if (request.url !== '/') return response.writeHead(404).end();
    if (!request.headers.cookie?.includes('fixture=ready')) response.setHeader('Set-Cookie', 'fixture=ready; HttpOnly; SameSite=Lax; Path=/');
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/',
    close: () => new Promise(resolve => server.close(resolve))
  };
}

export const fixtureAdapter = url => ({
  url, model: 'relay-echo', modelLabel: 'Relay Echo', origins: [],
  selectors: { input: '#input', send: '#send', user: '[data-role=user]', response: '[data-role=assistant]',
    generating: '#generating', newChat: '#new', model: '#model' }
});
