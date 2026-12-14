import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { SingleUserAuth } from './auth.js';
import { registerTools, type ToolOptions } from './tools.js';
import { Workspace } from './workspace.js';

export const INSTRUCTIONS = `Deck Studio: Mattia's board and card game projects on his home server.

Workspace layout (every path is relative to it):
- projects/<name>: deck-designer projects. deck.yaml defines component types, fields and sizes; templates/ holds Liquid templates and CSS; data/ holds rows (CSV, YAML, JSON or one Markdown file per card); assets/ artwork; fonts/ vendored fonts.
- repos/<name>: other repositories (deck-designer itself, print-cards, web games). Read and edit like any code.
- archive/<name>: original Cider projects kept for reference. Read-only.

Working loop for a deck: deck_cards to read it, edit files, deck_validate (fix every error it names), deck_render on the few components you changed to look at them, then git_commit with a message that says what changed. Every project is a git repo, so commit before risky edits and use git_diff to review. Keep the existing file format of a project when editing (do not convert CSV to Markdown or the reverse unless asked). Templates are Liquid, not Handlebars. Fonts must be vendored files; network requests are blocked while rendering.`;

export function createMcpServer(ws: Workspace, options: ToolOptions = {}): McpServer {
  const server = new McpServer({ name: 'deck-studio', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  registerTools(server, ws, options);
  return server;
}

export interface HttpOptions {
  ws: Workspace;
  publicUrl: URL;
  port: number;
  host: string;
  stateDir: string;
  password: string;
  staticToken?: string;
}

export async function startHttp(options: HttpOptions): Promise<void> {
  const auth = await SingleUserAuth.create({
    stateDir: options.stateDir,
    password: options.password,
    ...(options.staticToken ? { staticToken: options.staticToken } : {}),
  });
  const mcpUrl = new URL('/mcp', options.publicUrl);

  // Download links: HMAC over (path, expiry) with a secret kept in the state dir.
  const secretFile = path.join(options.stateDir, 'share.key');
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const secret = fs.readFileSync(secretFile, 'utf8').trim();
  const sign = (payload: string) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const shareLink = (absolute: string, hours: number) => {
    const payload = Buffer.from(JSON.stringify({ p: options.ws.relative(absolute), e: Date.now() + hours * 3600_000 })).toString('base64url');
    return new URL(`/files/${payload}.${sign(payload)}/${encodeURIComponent(path.basename(absolute))}`, options.publicUrl).href;
  };

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/files/:token/:name', async (req, res) => {
    const [payload, signature] = String(req.params.token).split('.');
    const expected = payload ? sign(payload) : '';
    if (!payload || !signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      res.status(403).send('Invalid link.');
      return;
    }
    const { p, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { p: string; e: number };
    if (Date.now() > e) {
      res.status(410).send('Link expired.');
      return;
    }
    try {
      const file = await options.ws.resolve(p, { mustExist: true });
      res.download(file, path.basename(file));
    } catch {
      res.status(404).send('Not found.');
    }
  });

  app.use(
    mcpAuthRouter({
      provider: auth,
      issuerUrl: options.publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: 'Deck Studio',
      // The SDK lets dynamically registered client secrets expire after 30 days, and
      // ChatGPT registers once per connection: after a month it would get invalid_client.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );
  app.post('/consent', express.urlencoded({ extended: false }), (req, res, next) => {
    auth.consent(req, res).catch(next);
  });

  const bearer = requireBearerAuth({
    verifier: auth,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Stateless Streamable HTTP: a fresh server and transport per request. Tool
  // calls carry everything they need, so there is no session to lose on restart.
  app.post('/mcp', bearer, express.json({ limit: '20mb' }), async (req, res) => {
    const server = createMcpServer(options.ws, { shareLink });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('mcp request failed', error);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });
  const notAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', bearer, notAllowed);
  app.delete('/mcp', bearer, notAllowed);

  await new Promise<void>((resolve) => {
    app.listen(options.port, options.host, () => resolve());
  });
  console.error(`deck-studio MCP listening on ${options.host}:${options.port}, public ${mcpUrl.href}, workspace ${options.ws.root}`);
}
