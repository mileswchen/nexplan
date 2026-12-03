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

describe('MCP org management tools (P1, T-D4)', () => {
  it('org_list scopes to membership; all:true requires platform admin', async () => {
    const mine = await call('nexplan_org_list', { author: 'alice' });
    expect(JSON.stringify(mine.content)).toContain('acme');
    const allAsMember = await call('nexplan_org_list', { all: true, author: 'alice' });
    expect(allAsMember.isError).toBe(true);
    const allAsSuper = await call('nexplan_org_list', { all: true, author: 'admin' });
    expect(JSON.stringify(allAsSuper.content)).toContain('globex');
  });

  it('org_create requires platform admin; creator becomes org admin', async () => {
    const denied = await call('nexplan_org_create', { key: 'nope', author: 'alice' });
    expect(denied.isError).toBe(true);
    const made = await call('nexplan_org_create', { key: 'newco', name: 'New Co', author: 'admin' });
    expect(made.isError).toBeFalsy();
    const list = await call('nexplan_org_list', { author: 'admin' });
    expect(JSON.stringify(list.content)).toContain('newco');
  });

  it('member add/set-role/remove enforce org admin and last-admin guard', async () => {
    await ws.createUser({ id: 'carol', role: 'member' });
    const denied = await call('nexplan_org_member_add', { org: 'acme', id: 'carol', author: 'alice' });
    expect(denied.isError).toBe(true);
    const added = await call('nexplan_org_member_add', { org: 'acme', id: 'carol', role: 'viewer', author: 'admin' });
    expect(added.isError).toBeFalsy();
    // viewer can read but not write
    const read = await call('nexplan_backlog_list', { org: 'acme', author: 'carol' });
    expect(read.isError).toBeFalsy();
    const write = await call('nexplan_backlog_add', { items: [{ title: 'x' }], org: 'acme', author: 'carol' });
    expect(write.isError).toBe(true);
    const promoted = await call('nexplan_org_member_set_role', { org: 'acme', id: 'carol', role: 'member', author: 'admin' });
    expect(promoted.isError).toBeFalsy();
    const write2 = await call('nexplan_backlog_add', { items: [{ title: 'carol item' }], org: 'acme', author: 'carol' });
    expect(write2.isError).toBeFalsy();
    const removed = await call('nexplan_org_member_remove', { org: 'acme', id: 'carol', author: 'admin' });
    expect(removed.isError).toBeFalsy();
    const lastAdmin = await call('nexplan_org_member_remove', { org: 'acme', id: 'admin', author: 'admin' });
    expect(lastAdmin.isError).toBe(true);
  });

  it('member_add can create an account that joins only the invited org (F12)', async () => {
    const invited = await call('nexplan_org_member_add', {
      org: 'acme', id: 'dave', role: 'member', createAccount: true, password: 'pw123456', author: 'admin',
    });
    expect(invited.isError).toBeFalsy();
    const daveOrgs = await call('nexplan_org_list', { author: 'dave' });
    expect(JSON.stringify(daveOrgs.content)).toContain('acme');
    expect(JSON.stringify(daveOrgs.content)).not.toContain('"default"');
    const noPw = await call('nexplan_org_member_add', { org: 'acme', id: 'erin', createAccount: true, author: 'admin' });
    expect(noPw.isError).toBe(true);
  });
});
