// A throwaway TLS upstream for the edge-image tests: answers every request with the headers it received. Runs inside a container of the test network; never part of an image.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { createServer } from 'node:https';

const tls = { cert: readFileSync('/certs/cert.pem'), key: readFileSync('/certs/key.pem') };
const ports = process.argv.slice(2).map(Number);
for (const port of ports) {
  createServer(tls, (req, res) => {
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
        }),
      );
    });
  }).listen(port, '0.0.0.0');
}
