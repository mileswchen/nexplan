import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { startWebServer } from '../src/web/server.js';

let dir: string;
let server: http.Server;
let base: string;
const jar: Record<string, string> = {}; // userId → cookie

interface Json {
  [k: string]: unknown;
}

async function req(method: string, url: string, body?: unknown, as = 'admin'): Promise<{ status: number; body: Json }> {
  const res = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(jar[as] ? { cookie: jar[as] } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // Session switches re-issue the cookie; keep the jar current per identity.
  const sc = res.headers.getSetCookie?.() ?? [];
  if (sc.length) jar[as] = sc.map((c) => c.split(';')[0]).join('; ');
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : {} };
}

async function login(id: string, password: string) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, password }),
  });
  expect(res.status).toBe(200);
  jar[id] = (res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''])
    .map((c) => c.split(';')[0])
    .join('; ');
  return (await res.json()) as Json;
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nexplan-web-orgs-'));
  server = await startWebServer({ port: 0, root: dir });
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;

  const boot = await login('admin', 'admin');
  expect(boot.org).toBe('default');
  // Two tenants + disjoint members; alice/bob are also default-org members.
  expect((await req('POST', '/api/orgs', { key: 'acme', name: 'Acme' })).status).toBe(201);
  expect((await req('POST', '/api/orgs', { key: 'globex', name: 'Globex' })).status).toBe(201);
  for (const id of ['alice', 'bob', 'root2']) {
    expect((await req('POST', '/api/users', { id, name: id, role: id === 'root2' ? 'admin' : 'member', password: 'pass1234' })).status).toBe(201);
  }
  expect((await req('POST', '/api/orgs/acme/members', { id: 'alice', role: 'member' })).status).toBe(201);
  expect((await req('POST', '/api/orgs/globex/members', { id: 'bob', role: 'member' })).status).toBe(201);
  // A project + record inside acme, and a doc to test link isolation.
  expect((await req('POST', '/api/projects?org=acme', { key: 'api', name: 'API' })).status).toBe(201);
  expect((await req('POST', '/api/workitems?org=acme&project=api', { title: 'acme secret' })).status).toBe(201);
  expect((await req('POST', '/api/docs?org=acme&project=api', { slug: 'acme-design', title: 'Acme design', body: '# acme' })).status).toBe(201);
  await login('alice', 'pass1234');
  await login('bob', 'pass1234');
  await login('root2', 'pass1234');
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('web multi-tenant: org context and isolation', () => {
  it('org lists only show memberships; super sees the management list separately', async () => {
    const mine = (await req('GET', '/api/orgs', undefined, 'alice')).body as unknown as Json[];
    expect(mine.map((o) => o.key).sort()).toEqual(['acme', 'default']);
    const all = (await req('GET', '/api/admin/orgs')).body as unknown as Json[];
    expect(all.map((o) => o.key).sort()).toEqual(['acme', 'default', 'globex']);
    expect((await req('GET', '/api/admin/orgs', undefined, 'alice')).status).toBe(403);
  });

  it('T1 REST: cross-org reads and writes are 404 for members and non-member super', async () => {
    for (const as of ['alice', 'root2']) {
      expect((await req('GET', '/api/workspace?org=globex', undefined, as)).status).toBe(404);
      expect((await req('GET', '/api/workitems?org=globex&project=default', undefined, as)).status).toBe(404);
      expect((await req('POST', '/api/workitems?org=globex&project=default', { title: 'x' }, as)).status).toBe(404);
      expect((await req('GET', '/api/docs/acme-design?org=globex&project=api', undefined, as)).status).toBe(404);
    }
    // bob lives in globex: acme is invisible to him
    expect((await req('GET', '/api/workitems?org=acme&project=api', undefined, 'bob')).status).toBe(404);
    // alice in her own org is fine
    expect((await req('GET', '/api/workitems?org=acme&project=api', undefined, 'alice')).status).toBe(200);
  });

  it('T3 REST: project lists and stats are org-scoped', async () => {
    const acme = (await req('GET', '/api/projects?org=acme')).body as unknown as Json[];
    expect(acme.map((p) => p.key).sort()).toEqual(['api', 'default']);
    const def = (await req('GET', '/api/projects')).body as unknown as Json[];
    expect(def.map((p) => p.key)).toEqual(['default']);
    const stats = (await req('GET', '/api/projects/stats?org=acme')).body as unknown as Json[];
    expect(stats.map((p) => p.key).sort()).toEqual(['api', 'default']);
  });

  it('session org switch moves every subsequent no-org call', async () => {
    expect((await req('POST', '/api/session/org', { org: 'acme' }, 'alice')).status).toBe(200);
    const w = await req('GET', '/api/workspace', undefined, 'alice');
    expect(w.body.currentOrg).toBe('acme');
    expect((w.body.projects as Json[]).map((p) => p.key).sort()).toEqual(['api', 'default']);
    const items = (await req('GET', '/api/workitems?project=api', undefined, 'alice')).body as unknown as Json[];
    expect(items.map((i) => i.title)).toEqual(['acme secret']);
    // switching to a non-member org is refused and keeps the old session org
    expect((await req('POST', '/api/session/org', { org: 'globex' }, 'alice')).status).toBe(404);
    expect((await req('GET', '/api/workspace', undefined, 'alice')).body.currentOrg).toBe('acme');
    await req('POST', '/api/session/org', { org: 'default' }, 'alice');
    expect((await req('GET', '/api/workspace', undefined, 'alice')).body.currentOrg).toBe('default');
  });

  it('T4 REST: docs resolve inside the org only', async () => {
    // alice on default org cannot see the acme doc even with the right project key
    expect((await req('GET', '/api/docs/acme-design?project=api', undefined, 'alice')).status).toBe(404);
    await req('POST', '/api/session/org', { org: 'acme' }, 'alice');
    expect((await req('GET', '/api/docs/acme-design?project=api', undefined, 'alice')).status).toBe(200);
    await req('POST', '/api/session/org', { org: 'default' }, 'alice');
  });

  it('T7 REST: suspended org blocks member reads and all writes', async () => {
    expect((await req('PATCH', '/api/orgs/acme', { status: 'suspended' })).status).toBe(200);
    expect((await req('GET', '/api/workspace?org=acme', undefined, 'alice')).status).toBe(404);
    expect((await req('POST', '/api/workitems?org=acme&project=api', { title: 'x' }, 'alice')).status).toBe(403);
    // org admin (creator) keeps read access for export
    expect((await req('GET', '/api/workitems?org=acme&project=api')).status).toBe(200);
    expect((await req('PATCH', '/api/orgs/acme', { status: 'active' })).status).toBe(200);
    expect((await req('GET', '/api/workitems?org=acme&project=api', undefined, 'alice')).status).toBe(200);
  });

  it('member management requires org admin; lifecycle requires platform admin', async () => {
    expect((await req('POST', '/api/orgs/acme/members', { id: 'bob', role: 'member' }, 'alice')).status).toBe(403);
    expect((await req('POST', '/api/orgs', { key: 'initech' }, 'alice')).status).toBe(403);
    expect((await req('PATCH', '/api/orgs/acme', { status: 'suspended' }, 'alice')).status).toBe(403);
    expect((await req('POST', '/api/orgs/acme/members', { id: 'bob', role: 'viewer' })).status).toBe(201);
    expect((await req('DELETE', '/api/orgs/acme/members/bob')).status).toBe(200);
    // last org admin cannot be removed
    expect((await req('DELETE', '/api/orgs/acme/members/admin')).status).toBe(403);
  });

  it('T6 REST: legacy no-org calls keep landing in the default org', async () => {
    expect((await req('POST', '/api/workitems', { title: 'legacy default item' }, 'alice')).status).toBe(201);
    const items = (await req('GET', '/api/workitems', undefined, 'alice')).body as unknown as Json[];
    expect(items.map((i) => i.title)).toContain('legacy default item');
    expect((await req('GET', '/api/workitems?org=acme&project=default', undefined, 'alice')).body).toEqual([]);
  });

  it('T8 REST: traversal org/project keys never escape the tenant root', async () => {
    expect((await req('GET', '/api/workspace?org=../')).status).toBe(400);
    expect((await req('GET', '/api/workitems?org=acme&project=..%2F..%2Fusers')).status).toBe(404);
    expect((await req('POST', '/api/orgs', { key: '../evil' })).status).toBe(400);
  });
});
