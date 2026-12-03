import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Workspace } from '../src/core/workspace.js';
import { registerNexplanTools } from '../src/mcp/tools.js';

let dir: string;
let client: Client;
let server: McpServer;
let ws: Workspace;
let savedOrgEnv: string | undefined;

beforeEach(async () => {
  savedOrgEnv = process.env.NEXPLAN_ORG;
  delete process.env.NEXPLAN_ORG;
  dir = await mkdtemp(path.join(tmpdir(), 'nexplan-mcp-orgs-'));
  ws = new Workspace({ root: dir, agentName: 'mcp-agent', autoCommit: true });
  await ws.init();
  await ws.createUser({ id: 'alice', role: 'member' });
  await ws.createOrg({ key: 'acme', name: 'Acme' }, 'admin');
  await ws.createOrg({ key: 'globex', name: 'Globex' }, 'admin');
  await ws.setMember('acme', 'alice', 'member', 'admin');
  server = new McpServer({ name: 'nexplan', version: '0.2.0' });
  registerNexplanTools(server, ws);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '1.0.0' });
  await server.connect(serverT);
  await client.connect(clientT);
});

afterEach(async () => {
  await client.close();
  await server.close();
  if (savedOrgEnv === undefined) delete process.env.NEXPLAN_ORG;
  else process.env.NEXPLAN_ORG = savedOrgEnv;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function call(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}

describe('MCP multi-tenant org passthrough', () => {
  it('T1 MCP: org param scopes writes and reads; cross-org is denied', async () => {
    const added = await call('nexplan_backlog_add', {
      items: [{ title: 'acme only' }],
      org: 'acme',
      author: 'alice',
    });
    expect(added.isError).toBeFalsy();
    const inAcme = await call('nexplan_backlog_list', { org: 'acme', author: 'alice' });
    expect(JSON.stringify(inAcme.content)).toContain('acme only');
    const inDefault = await call('nexplan_backlog_list', { author: 'alice' });
    expect(JSON.stringify(inDefault.content)).not.toContain('acme only');
    const cross = await call('nexplan_backlog_list', { org: 'globex', author: 'alice' });
    expect(cross.isError).toBe(true);
    expect(JSON.stringify(cross.content)).toContain('org not found');
    const crossWrite = await call('nexplan_backlog_add', { items: [{ title: 'x' }], org: 'globex', author: 'alice' });
    expect(crossWrite.isError).toBe(true);
  });

  it('T2 MCP: same project key in two orgs stays independent', async () => {
    await call('nexplan_project_create', { key: 'api', org: 'acme', author: 'admin' });
    await call('nexplan_project_create', { key: 'api', org: 'globex', author: 'admin' });
    await call('nexplan_backlog_add', { items: [{ title: 'acme api' }], project: 'api', org: 'acme', author: 'admin' });
    await call('nexplan_backlog_add', { items: [{ title: 'globex api' }], project: 'api', org: 'globex', author: 'admin' });
    const a = await call('nexplan_backlog_list', { project: 'api', org: 'acme', author: 'admin' });
    const g = await call('nexplan_backlog_list', { project: 'api', org: 'globex', author: 'admin' });
    expect(JSON.stringify(a.content)).toContain('acme api');
    expect(JSON.stringify(a.content)).not.toContain('globex api');
    expect(JSON.stringify(g.content)).toContain('globex api');
  });

  it('T6 MCP: $NEXPLAN_ORG and no-org compat both resolve predictably', async () => {
    await call('nexplan_backlog_add', { items: [{ title: 'env item' }], org: 'acme', author: 'alice' });
    process.env.NEXPLAN_ORG = 'acme';
    const viaEnv = await call('nexplan_backlog_list', { author: 'alice' });
    expect(JSON.stringify(viaEnv.content)).toContain('env item');
    delete process.env.NEXPLAN_ORG;
    const viaDefault = await call('nexplan_backlog_list', { author: 'alice' });
    expect(JSON.stringify(viaDefault.content)).not.toContain('env item');
    // explicit org beats the env
    process.env.NEXPLAN_ORG = 'acme';
    const explicit = await call('nexplan_backlog_list', { org: 'default', author: 'alice' });
    expect(JSON.stringify(explicit.content)).not.toContain('env item');
  });

  it('project management tools are org-scoped', async () => {
    const created = await call('nexplan_project_create', { key: 'scoped', org: 'acme', author: 'admin' });
    expect(created.isError).toBeFalsy();
    const listAcme = await call('nexplan_project_list', { org: 'acme', author: 'admin' });
    expect(JSON.stringify(listAcme.content)).toContain('scoped');
    const listDefault = await call('nexplan_project_list', { author: 'admin' });
    expect(JSON.stringify(listDefault.content)).not.toContain('scoped');
    // a non-member super gets no data-plane access through MCP either (D3)
    await ws.createUser({ id: 'root2', role: 'admin' });
    const denied = await call('nexplan_backlog_list', { org: 'acme', author: 'root2' });
    expect(denied.isError).toBe(true);
  });
});
