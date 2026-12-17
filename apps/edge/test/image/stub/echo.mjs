// A throwaway TLS upstream for the edge-image tests: answers every request with the headers it received. Runs inside a container of the test network; never part of an image.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { createServer } from 'node:https';

const tls = { cert: readFileSync('/certs/cert.pem'), key: readFileSync('/certs/key.pem') };
const ports = process.argv.slice(2).map(Number);
for (const port of ports) {
  const server = createServer(tls, (req, res) => {
    let bytes = 0;
    req.on('data', (chunk) => (bytes += chunk.length));
    req.on('end', () => {
      // the browser test loads real pages: a data route the page reads answers like a failed upstream (the page falls back to its static catalogue); every other path echoes
      if (req.url.startsWith('/api/v1/public/price-quote')) {
        res.statusCode = 503;
        res.end('{}');
        return;
      }
      res.setHeader('content-type', 'application/json');
      // R1 HIGH-1 (response direction): an upstream that names edge-written response headers in its own Connection must not make the proxy drop them
      const reply = req.headers['x-stub-reply-connection'];
      if (typeof reply === 'string') res.setHeader('connection', reply);
      res.end(
        JSON.stringify({
          port,
          method: req.method,
          url: req.url,
          headers: req.headers,
          bytes,
          peer: req.socket.remoteAddress,
          peerPort: req.socket.remotePort,
        }),
      );
    });
  });
  // ENG-T8 R1 cycle 2 (Upgrade): an upstream that DOES take a protocol upgrade answers 101 and echoes the tunnel. The edge must never reach it with an Upgrade header.
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => undefined);
  });
  server.listen(port, '0.0.0.0');
}
