import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { GovernedHttpClient } from './GovernedHttpClient.js';

test('governed binary reads honor Retry-After, request ceiling and nonretryable status', async () => {
  let requests = 0;
  const arrivals: number[] = [];
  const server = createServer((request, response) => {
    requests++;
    arrivals.push(Date.now());
    if (request.url === '/absent') {
      response.writeHead(404).end();
      return;
    }
    if (requests === 1) response.writeHead(429, { 'Retry-After': '1' }).end();
    else response.writeHead(200).end(Buffer.from([255, 0, 128]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const client = new GovernedHttpClient({ requestCeiling: 2, minDelayMs: 0, maxAttempts: 3 });
    assert.deepEqual((await client.FetchBytes(base)).bytes, Buffer.from([255, 0, 128]));
    assert.ok(arrivals[1] - arrivals[0] >= 980);
    await assert.rejects(client.FetchText(base), /ceiling/);
    assert.equal(requests, 2);
    await assert.rejects(new GovernedHttpClient({ maxAttempts: 3 }).FetchBytes(base + '/absent'), /404/);
    assert.equal(requests, 3);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('an over-cap publisher wait closes the request without a retry', async () => {
  const server = createServer((_request, response) => response.writeHead(429, { 'Retry-After': '121' }).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const client = new GovernedHttpClient({ minDelayMs: 0, maxAttempts: 3 });
    await assert.rejects(client.FetchBytes(base), /HTTP 429.*exceeds the 120-second cap/);
    assert.equal(client.requestCount, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('OFR JSON retains retries for HTTP client errors and malformed responses', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    if (requests === 1) response.writeHead(404).end();
    else if (requests === 2) response.writeHead(200).end('malformed JSON');
    else response.writeHead(200).end('{"reconciled":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const client = new GovernedHttpClient({ minDelayMs: 0, maxAttempts: 3, requestCeiling: 3 });
    assert.deepEqual((await client.FetchJson(base)).json, { reconciled: true });
    assert.equal(client.requestCount, 3);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
