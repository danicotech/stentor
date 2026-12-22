import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { startHealthServer } from '../src/shared/health.ts';

test('readiness binds loopback, follows Discord readiness and exposes no config', async () => {
  let ready = false;
  const server = await startHealthServer(0, () => ready);
  try {
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    assert.equal(addr.address, '127.0.0.1');
    const url = `http://127.0.0.1:${addr.port}`;
    const notReady = await fetch(url + '/healthz');
    assert.equal(notReady.status, 503);
    assert.deepEqual(await notReady.json(), { ready: false });
    ready = true;
    const healthy = await fetch(url + '/healthz');
    assert.equal(healthy.status, 200);
    assert.equal(healthy.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await healthy.json(), { ready: true });
    assert.equal((await fetch(url + '/config')).status, 404);
    assert.equal((await fetch(url + '/healthz', { method: 'POST' })).status, 404);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
test('readiness rejects invalid ports', async () => {
  for (const port of [-1, 65536, NaN, 1.5]) {
    await assert.rejects(startHealthServer(port, () => true));
  }
});
