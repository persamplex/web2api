import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { webURL } from './config.mjs';

export const publicAddress = address => ipaddr.isValid(address) && ipaddr.process(address).range() === 'unicast';
const portOf = url => Number(url.port || (url.protocol === 'https:' ? 443 : 80));

export async function browserProxy(config, trace) {
  const sockets = new Set();
  let blocks = 0;
  const denied = phase => { if (++blocks <= 20) trace('browser.egress_denied', { phase }, 'warn'); };
  async function destination(url) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid browser destination');
    if (config.publicURL?.hostname === url.hostname) {
      throw new Error('Destination blocked');
    }
    const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true });
    if (!addresses.length || !config.privateOrigins.has(url.origin) && addresses.some(entry => !publicAddress(entry.address))) {
      throw new Error('Destination address blocked');
    }
    if (portOf(url) === config.port) {
      const local = new Set(Object.values(networkInterfaces()).flat().map(entry => ipaddr.process(entry.address).toString()));
      if (addresses.some(({ address }) => local.has(ipaddr.process(address).toString()) ||
        ipaddr.process(address).range() === 'loopback')) throw new Error('Administration address blocked');
    }
    return addresses[0].address;
  }
  function failed(socket) {
    if (!socket.destroyed) socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }
  const proxy = http.createServer({ requestTimeout: 20000 }, async (request, response) => {
    try {
      const url = webURL(request.url);
      if (url.protocol !== 'http:') throw new Error('Invalid proxy request');
      const address = await destination(url);
      const headers = { ...request.headers, host: url.host };
      for (const header of ['proxy-authorization', 'proxy-connection', 'connection', 'upgrade']) delete headers[header];
      const upstream = http.request({ hostname: address, port: portOf(url), path: url.pathname + url.search, method: request.method, headers, timeout: 30000 }, result => {
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      });
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => response.destroy());
      response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
      request.pipe(upstream);
    } catch {
      denied('http');
      response.writeHead(403, { 'x-web2api-egress-denied': '1' }).end();
    }
  });
  proxy.on('connect', async (request, socket, head) => {
    try {
      const url = webURL('https://' + request.url);
      if (url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid tunnel');
      const address = await destination(url);
      if (socket.destroyed) return;
      const upstream = net.connect(portOf(url), address);
      upstream.setTimeout(120000, () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      upstream.on('close', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
    } catch {
      denied('connect');
      failed(socket);
    }
  });
  proxy.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((ok, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', ok));
  return {
    url: 'http://127.0.0.1:' + proxy.address().port,
    close() {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  };
}
