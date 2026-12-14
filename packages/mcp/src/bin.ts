#!/usr/bin/env node
import fs from 'node:fs/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer, startHttp } from './server.js';
import { Workspace } from './workspace.js';

/**
 * deck-mcp            HTTP server (Streamable HTTP + OAuth), for claude.ai and the apps
 * deck-mcp --stdio    stdio server, for Claude Code on the same machine or over ssh
 *
 * Environment:
 *   DECK_WORKSPACE        workspace root (default /workspace)
 *   DECK_MCP_PUBLIC_URL   https URL the server is reached at, e.g. https://deck.andolfatto.eu
 *   DECK_MCP_PASSWORD     password asked on the consent page (>= 12 chars)
 *   DECK_MCP_TOKEN        optional static bearer token, accepted alongside OAuth
 *   DECK_MCP_STATE        where OAuth state is kept (default /state)
 *   PORT, HOST            listen address (default 8787, 0.0.0.0)
 */
async function main(): Promise<void> {
  const root = await fs.realpath(process.env.DECK_WORKSPACE ?? '/workspace');
  const ws = new Workspace(root);

  if (process.argv.includes('--stdio')) {
    const server = createMcpServer(ws);
    await server.connect(new StdioServerTransport());
    return;
  }

  const publicUrl = process.env.DECK_MCP_PUBLIC_URL;
  const password = process.env.DECK_MCP_PASSWORD;
  if (!publicUrl || !password) {
    throw new Error('DECK_MCP_PUBLIC_URL and DECK_MCP_PASSWORD are required in HTTP mode.');
  }
  await startHttp({
    ws,
    publicUrl: new URL(publicUrl),
    port: Number(process.env.PORT ?? 8787),
    host: process.env.HOST ?? '0.0.0.0',
    stateDir: process.env.DECK_MCP_STATE ?? '/state',
    password,
    ...(process.env.DECK_MCP_TOKEN ? { staticToken: process.env.DECK_MCP_TOKEN } : {}),
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
