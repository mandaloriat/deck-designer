import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

/**
 * A single-user OAuth 2.1 authorization server, good for one person's home
 * server and nothing more.
 *
 * - Clients register dynamically (RFC 7591), which is what Claude does.
 * - The authorize step shows a password form. The password is the only secret.
 * - Tokens are opaque random strings; only their SHA-256 is stored, in a JSON
 *   file under the state directory, so a restart does not log Claude out.
 * - Access tokens last an hour, refresh tokens rotate on use and last 60 days.
 *
 * A static bearer token can be configured too, for Claude Code or for clients
 * that send a fixed Authorization header.
 */

const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 60 * 60 * 24 * 60;
const CODE_TTL = 5 * 60;
const PENDING_TTL = 10 * 60;

interface StoredToken {
  kind: 'access' | 'refresh';
  clientId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

interface State {
  clients: Record<string, OAuthClientInformationFull>;
  tokens: Record<string, StoredToken>;
}

interface Pending {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expiresAt: number;
}

interface Code {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const random = () => crypto.randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

export class SingleUserAuth implements OAuthServerProvider {
  private state: State = { clients: {}, tokens: {} };
  private pending = new Map<string, Pending>();
  private codes = new Map<string, Code>();
  private failures: number[] = [];
  private readonly file: string;

  private constructor(
    stateDir: string,
    private readonly passwordHash: string,
    private readonly staticTokenHash: string | undefined,
  ) {
    this.file = path.join(stateDir, 'oauth.json');
  }

  static async create(options: { stateDir: string; password: string; staticToken?: string }): Promise<SingleUserAuth> {
    if (options.password.length < 12) throw new Error('DECK_MCP_PASSWORD must be at least 12 characters.');
    await fs.mkdir(options.stateDir, { recursive: true });
    const auth = new SingleUserAuth(
      options.stateDir,
      sha(options.password),
      options.staticToken ? sha(options.staticToken) : undefined,
    );
    try {
      auth.state = JSON.parse(await fs.readFile(auth.file, 'utf8')) as State;
    } catch {
      /* first start */
    }
    auth.prune();
    return auth;
  }

  private prune(): void {
    const t = now();
    for (const [k, v] of Object.entries(this.state.tokens)) if (v.expiresAt < t) delete this.state.tokens[k];
    for (const [k, v] of this.pending) if (v.expiresAt < t) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expiresAt < t) this.codes.delete(k);
  }

  private async save(): Promise<void> {
    this.prune();
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.state.clients[id],
      registerClient: async (client) => {
        const full = { ...client, client_id: crypto.randomUUID(), client_id_issued_at: now() } as OAuthClientInformationFull;
        this.state.clients[full.client_id] = full;
        await this.save();
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const id = random();
    this.pending.set(id, { client, params, expiresAt: now() + PENDING_TTL });
    res.status(200).type('html').send(consentPage(id, client, params.redirectUri));
  }

  /** POST /consent: checks the password and redirects back to the client with a code. */
  async consent(req: Request, res: Response): Promise<void> {
    this.prune();
    const id = String(req.body?.request ?? '');
    const pending = this.pending.get(id);
    if (!pending) {
      res.status(400).type('html').send(page('Richiesta scaduta', '<p>Torna all\'app da cui stavi collegando Deck Studio e riprova.</p>'));
      return;
    }
    if (req.body?.decision !== 'allow') {
      this.pending.delete(id);
      const denied = new URL(pending.params.redirectUri);
      denied.searchParams.set('error', 'access_denied');
      if (pending.params.state) denied.searchParams.set('state', pending.params.state);
      res.redirect(302, denied.toString());
      return;
    }
    const recent = this.failures.filter((t) => t > now() - 15 * 60);
    this.failures = recent;
    if (recent.length >= 5) {
      res.status(429).type('html').send(page('Troppi tentativi', '<p>Riprova tra un quarto d\'ora.</p>'));
      return;
    }
    const given = sha(String(req.body?.password ?? ''));
    if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(this.passwordHash))) {
      this.failures.push(now());
      await new Promise((r) => setTimeout(r, 1000));
      res.status(401).type('html').send(consentPage(id, pending.client, pending.params.redirectUri, 'Password errata.'));
      return;
    }
    this.pending.delete(id);
    const target = new URL(pending.params.redirectUri);
    const code = random();
    this.codes.set(code, { clientId: pending.client.client_id, params: pending.params, expiresAt: now() + CODE_TTL });
    target.searchParams.set('code', code);
    if (pending.params.state) target.searchParams.set('state', pending.params.state);
    res.redirect(302, target.toString());
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const entry = this.codes.get(code);
    if (!entry || entry.clientId !== client.client_id) throw new InvalidGrantError('Unknown authorization code');
    return entry.params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    this.prune();
    const entry = this.codes.get(code);
    if (!entry || entry.clientId !== client.client_id) throw new InvalidGrantError('Unknown or expired authorization code');
    if (redirectUri && redirectUri !== entry.params.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    this.codes.delete(code);
    return this.issue(client.client_id, entry.params.scopes ?? [], entry.params.resource?.href);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[]): Promise<OAuthTokens> {
    this.prune();
    const key = sha(refreshToken);
    const entry = this.state.tokens[key];
    if (!entry || entry.kind !== 'refresh' || entry.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid refresh token');
    }
    delete this.state.tokens[key];
    return this.issue(client.client_id, scopes?.length ? scopes : entry.scopes, entry.resource);
  }

  private async issue(clientId: string, scopes: string[], resource?: string): Promise<OAuthTokens> {
    const access = random();
    const refresh = random();
    const base = { clientId, scopes, ...(resource ? { resource } : {}) };
    this.state.tokens[sha(access)] = { ...base, kind: 'access', expiresAt: now() + ACCESS_TTL };
    this.state.tokens[sha(refresh)] = { ...base, kind: 'refresh', expiresAt: now() + REFRESH_TTL };
    await this.save();
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: ACCESS_TTL,
      refresh_token: refresh,
      ...(scopes.length ? { scope: scopes.join(' ') } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const hash = sha(token);
    if (this.staticTokenHash && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(this.staticTokenHash))) {
      // The bearer middleware insists on an expiry; a static token is valid until it is removed from .env.
      return { token, clientId: 'static', scopes: [], expiresAt: now() + ACCESS_TTL };
    }
    const entry = this.state.tokens[hash];
    if (!entry || entry.kind !== 'access' || entry.expiresAt < now()) throw new InvalidTokenError('Invalid or expired token');
    return {
      token,
      clientId: entry.clientId,
      scopes: entry.scopes,
      expiresAt: entry.expiresAt,
      ...(entry.resource ? { resource: new URL(entry.resource) } : {}),
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    delete this.state.tokens[sha(request.token)];
    await this.save();
  }
}

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1rem;color:#1d1d1f;background:#faf9f6}
h1{font-size:1.3rem}input[type=password]{width:100%;padding:.6rem;font-size:1rem;margin:.5rem 0 1rem;box-sizing:border-box}
button{padding:.6rem 1rem;font-size:1rem;margin-right:.5rem;cursor:pointer}.err{color:#b00020}.muted{color:#666;font-size:.9rem;word-break:break-all}
@media (prefers-color-scheme:dark){body{background:#161616;color:#eee}.muted{color:#999}}
</style></head><body><h1>${escape(title)}</h1>${body}</body></html>`;
}

function consentPage(id: string, client: OAuthClientInformationFull, redirectUri: string, error?: string): string {
  const name = client.client_name ?? client.client_id;
  return page(
    'Deck Studio',
    `<p><strong>${escape(name)}</strong> chiede accesso ai tuoi progetti di carte.</p>
<p class="muted">Rimanda a: ${escape(new URL(redirectUri).origin)}</p>
${error ? `<p class="err">${escape(error)}</p>` : ''}
<form method="post" action="/consent">
<input type="hidden" name="request" value="${escape(id)}">
<label>Password<input type="password" name="password" autocomplete="current-password" autofocus></label>
<button name="decision" value="allow" type="submit">Consenti</button>
<button name="decision" value="deny" type="submit">Rifiuta</button>
</form>`,
  );
}
