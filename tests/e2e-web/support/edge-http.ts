// A raw HTTP/1.1 request to the edge on 127.0.0.1 with an explicit Host header: precise (no browser, no DNS, no path normalisation by a client)
// and it can send the malformed paths an attacker would (`..`, encoded separators).
import { request, type IncomingHttpHeaders } from 'node:http';
import { EDGE_PORT, HOST, type OriginName } from './edge.ts';

export interface EdgeReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export function edgeRequest(
  origin: OriginName | { host: string },
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<EdgeReply> {
  const host = typeof origin === 'string' ? HOST[origin] : origin.host;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: EDGE_PORT,
        path,
        method: options.method ?? 'GET',
        headers: { host: `${host}:${String(EDGE_PORT)}`, connection: 'close', ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}
