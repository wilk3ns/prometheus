import { loadConfig } from './config.js';
import { createSandboxServer } from './server.js';
import { JobVerifier } from './signature.js';

const config = loadConfig();
const server = createSandboxServer(config, new JobVerifier(config.jobPublicJwk));
server.listen(config.port, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'doc-sandbox', event: 'LISTENING', port: config.port }));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => server.close(() => process.exit(0)));
