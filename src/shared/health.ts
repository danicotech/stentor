import { createServer, type Server } from 'node:http';

/** Loopback-only readiness for the Windows supervisor; never exposes credentials. */
export async function startHealthServer(port: number, isReady: () => boolean): Promise<Server> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('STENTOR_HEALTH_PORT must be an integer between 0 and 65535');
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'GET' || req.url !== '/healthz') {
      res.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const ready = isReady();
    res.writeHead(ready ? 200 : 503).end(JSON.stringify({ ready }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
