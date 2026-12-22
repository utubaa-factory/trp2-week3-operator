// Transport and signature handling adapted from our Week 2 harness (trp2-week2-harness/src/frontdoor).
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Engine } from '../engine.ts';
import { operatorTools, TOOLS, type Meta, type ToolName } from './contract.ts';
import { verifyRequest } from './signature.ts';

export type FrontDoorDeps = {
  engine: Engine;
  secret: string;
  info: { name: string; version: string };
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

function buildMcp(deps: FrontDoorDeps, meta: Meta): McpServer {
  const server = new McpServer(deps.info);
  const tools = operatorTools(deps.engine, deps.info);
  for (const name of Object.keys(TOOLS) as ToolName[]) {
    server.registerTool(name, { description: TOOLS[name].description, inputSchema: TOOLS[name].input }, async (args: Record<string, unknown>) => {
      try {
        const out = tools[name](args, meta);
        // Field names only: they show us the real contract without writing tokens or mail to the log.
        deps.log?.('call', { tool: name, fields: Object.keys(args).sort() });
        return { content: [{ type: 'text' as const, text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        deps.log?.('call failed', { tool: name, fields: Object.keys(args).sort(), error });
        return { isError: true, content: [{ type: 'text' as const, text: error }] };
      }
    });
  }
  return server;
}

export function createApp(deps: FrontDoorDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  // The signature covers the exact bytes sent, so read them raw.
  app.post('/mcp', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const check = verifyRequest(deps.secret, req.headers, raw, Math.floor(Date.now() / 1000));
    if (!check.ok) {
      deps.log?.('rejected call', { reason: check.reason });
      res.status(401).json({ error: 'unauthorized', reason: check.reason });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'invalid json' });
      return;
    }
    const server = buildMcp(deps, { messageId: req.header('webhook-id') });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  });
  app.all('/mcp', (_req, res) => {
    res.status(405).set('allow', 'POST').json({ error: 'method not allowed' });
  });
  return app;
}
