import { acceptanceServer, assertNoGithubToken } from './service.js';

/** Entry of the `runtime-acceptance` container (software-factory#602). */
assertNoGithubToken(process.env);
const claudeBin = process.env.CLAUDE_CODE_BIN, mcp = process.env.PLAYWRIGHT_MCP_BIN;
if (!claudeBin || !mcp) throw new Error('ACCEPTANCE_TOOLS_MISSING');
const credentials: Record<string, string>[] = [];
if (process.env.ANTHROPIC_API_KEY) credentials.push({ ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY });
if (process.env.CLAUDE_CODE_OAUTH_TOKEN) credentials.push({ CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN });
// Without model credentials the service stays up and healthy (the rollout can precede the secrets) and defers every run; /health says so.
if (!credentials.length) console.log(JSON.stringify({ service: 'factory-acceptance', warning: 'ACCEPTANCE_MODEL_CREDENTIAL_MISSING' }));
const server = acceptanceServer({ dataDir: process.env.ACCEPTANCE_DATA_DIR ?? '/data/acceptance', claudeBin, mcpCommand: ['node', mcp], credentials, env: process.env,
  ...(process.env.CLAUDE_CODE_TMP ? { tmp: process.env.CLAUDE_CODE_TMP } : {}) });
const port = Number(process.env.ACCEPTANCE_PORT ?? '8097');
server.listen(port, '0.0.0.0', () => console.log(JSON.stringify({ service: 'factory-acceptance', port })));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close(() => process.exit(0)));
