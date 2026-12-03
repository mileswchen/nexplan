import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Workspace } from '../src/core/workspace.js';

let dir: string;
let ws: Workspace;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nexplan-org-'));
  ws = new Workspace({ root: dir, agentName: 'test-agent', autoCommit: true });
  await ws.init();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Two orgs with disjoint members; admin is platform super + default org admin. */
async function seedTwoOrgs() {
  await ws.createUser({ id: 'alice', role: 'member' });
  await ws.createUser({ id: 'bob', role: 'member' });
  await ws.createOrg({ key: 'acme', name: 'Acme' }, 'admin');
  await ws.createOrg({ key: 'globex', name: 'Globex' }, 'admin');
  await ws.setMember('acme', 'alice', 'member', 'admin');
  await ws.setMember('globex', 'bob', 'member', 'admin');
}

describe('multi-tenant isolation', () => {
  it('T1: a member of one org cannot read or write another org', async () => {
    await seedTwoOrgs();
    await ws.getStore('default', 'acme').createWorkItem({ title: 'acme secret', author: 'alice' });
    // cross-org reads/writes are denied with a non-leaking message
    await expect(ws.assertProjectAccess('default', 'alice', { org: 'globex' })).rejects.toThrow(/org not found/);
    await expect(ws.assertProjectAccess('default', 'alice', { org: 'globex', write: true })).rejects.toThrow(/org not found/);
    await expect(ws.assertCanWrite('alice', 'globex')).rejects.toThrow(/org not found/);
    await expect(ws.deleteWorkItem('default', 'WI-1', 'alice', 'globex')).rejects.toThrow(/org not found/);
    // own org is fine
    await expect(ws.assertProjectAccess('default', 'alice', { org: 'acme', write: true })).resolves.toBeUndefined();
    // unregistered ghost gets no access to a non-default org either
    await expect(ws.assertProjectAccess('default', 'ghost', { org: 'acme' })).rejects.toThrow(/org not found/);
  });

  it('T2: same project key in two orgs stays independent', async () => {
    await seedTwoOrgs();
    await ws.createProject({ key: 'api', org: 'acme' });
    await ws.createProject({ key: 'api', org: 'globex' });
    const a = await ws.getStore('api', 'acme').createWorkItem({ title: 'acme api', author: 'alice' });
    const b = await ws.getStore('api', 'globex').createWorkItem({ title: 'globex api', author: 'bob' });
    expect(a.id).toBe('WI-1');
    expect(b.id).toBe('WI-1');
    expect((await ws.getStore('api', 'acme').getWorkItem('WI-1'))?.title).toBe('acme api');
    expect((await ws.getStore('api', 'globex').getWorkItem('WI-1'))?.title).toBe('globex api');
    expect((await ws.listProjects('acme')).map((p) => p.key).sort()).toEqual(['api', 'default']);
    expect((await ws.listProjects('globex')).map((p) => p.key).sort()).toEqual(['api', 'default']);
  });

  it('T3: org lists and stats never leak other tenants; super is management-only', async () => {
    await seedTwoOrgs();
    expect((await ws.listOrgsFor('alice')).map((o) => o.key).sort()).toEqual(['acme', 'default']);
    expect((await ws.listOrgsFor('bob')).map((o) => o.key).sort()).toEqual(['default', 'globex']);
    expect((await ws.listOrgsFor('admin')).map((o) => o.key).sort()).toEqual(['acme', 'default', 'globex']);
    expect((await ws.listAllOrgs()).map((o) => o.key).sort()).toEqual(['acme', 'default', 'globex']);
    // super (admin) created acme/globex so is their org admin; a super that is
    // NOT a member gets no data-plane access (D3).
    await ws.createUser({ id: 'root2', role: 'admin' });
    await expect(ws.assertProjectAccess('default', 'root2', { org: 'acme' })).rejects.toThrow(/org not found/);
    expect((await ws.listOrgsFor('root2')).map((o) => o.key)).toEqual(['default']);
    const stats = await ws.projectsStats('acme');
    expect(stats.map((s) => s.key)).toEqual(['default']);
  });

  it('T7: suspended org blocks writes and member reads, org admin keeps read', async () => {
    await seedTwoOrgs();
    await ws.setOrgStatus('acme', 'suspended', 'admin');
    await expect(ws.assertProjectAccess('default', 'alice', { org: 'acme', write: true })).rejects.toThrow(/suspended/);
    await expect(ws.assertProjectAccess('default', 'alice', { org: 'acme' })).rejects.toThrow(/org not found/);
    await ws.setMember('acme', 'admin', 'admin', 'admin');
    await expect(ws.assertProjectAccess('default', 'admin', { org: 'acme' })).resolves.toBeUndefined();
    await ws.setOrgStatus('acme', 'active', 'admin');
    await expect(ws.assertProjectAccess('default', 'alice', { org: 'acme', write: true })).resolves.toBeUndefined();
  });

  it('T8: traversal keys are rejected everywhere', async () => {
    await expect(ws.createOrg({ key: '../evil' }, 'admin')).rejects.toThrow(/invalid org key/);
    await expect(ws.createProject({ key: '..%2Fevil', org: 'acme' })).rejects.toThrow(/invalid project key/);
    await expect(ws.getProject('../../users', 'acme')).resolves.toBeNull();
    await expect(ws.assertOrgMember('../', 'admin')).rejects.toThrow(/invalid org key/);
    expect(() => ws.getStore('../evil', 'acme')).toThrow(/invalid project key/);
  });

  it('org lifecycle requires platform admin; members require org admin', async () => {
    await seedTwoOrgs();
    await expect(ws.createOrg({ key: 'initech' }, 'alice')).rejects.toThrow(/platform admin/);
    await expect(ws.setMember('acme', 'bob', 'member', 'alice')).rejects.toThrow(/org admin/);
    await expect(ws.setOrgStatus('acme', 'suspended', 'alice')).rejects.toThrow(/platform admin/);
    // last org admin cannot be removed
    await expect(ws.removeMember('acme', 'admin', 'admin')).rejects.toThrow(/last org admin/);
  });
});

describe('multi-tenant migration (zero-loss)', () => {
  /** Hand-built legacy schema-1 workspace with real entities. */
  async function seedLegacy(root: string) {
    await mkdir(path.join(root, 'users'), { recursive: true });
    await mkdir(path.join(root, 'projects', 'default', 'workitems'), { recursive: true });
    await mkdir(path.join(root, 'projects', 'default', 'docs'), { recursive: true });
    await writeFile(
      path.join(root, 'workspace.json'),
      JSON.stringify({ defaultProject: 'default', projects: ['default'], createdAt: '2026-01-01T00:00:00.000Z', enforcePermissions: false }),
    );
    await writeFile(
      path.join(root, 'users', 'admin.json'),
      JSON.stringify({ id: 'admin', name: 'admin', kind: 'human', role: 'admin', createdAt: '2026-01-01T00:00:00.000Z', passwordHash: 'scrypt$aa$bb' }),
    );
    await writeFile(path.join(root, 'projects', 'default', 'project.json'), JSON.stringify({ key: 'default', name: 'Default', description: '', members: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }));
    await writeFile(path.join(root, 'projects', 'default', 'workitems', 'WI-1.json'), JSON.stringify({ schema: 'workitem', id: 'WI-1', title: 'legacy item' }));
    await writeFile(path.join(root, 'projects', 'default', '.counters.json'), JSON.stringify({ WI: 1 }));
    await writeFile(path.join(root, 'projects', 'default', 'docs', 'old-design.md'), '# legacy doc\n');
  }

  it('T5: legacy data lands in orgs/default with roles mapped, idempotently', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nexplan-legacy-'));
    try {
      await seedLegacy(root);
      const w = new Workspace({ root, autoCommit: true });
      const res = await w.init();
      void res;
      const cfg = JSON.parse(await readFile(path.join(root, 'workspace.json'), 'utf8'));
      expect(cfg.schema).toBe(2);
      expect(cfg.defaultOrg).toBe('default');
      expect(cfg.orgs).toEqual(['default']);
      // entity + counter + doc survived the move
      expect(JSON.parse(await readFile(path.join(root, 'orgs', 'default', 'projects', 'default', 'workitems', 'WI-1.json'), 'utf8')).title).toBe('legacy item');
      expect(JSON.parse(await readFile(path.join(root, 'orgs', 'default', 'projects', 'default', '.counters.json'), 'utf8'))).toEqual({ WI: 1 });
      expect(await readFile(path.join(root, 'orgs', 'default', 'projects', 'default', 'docs', 'old-design.md'), 'utf8')).toContain('legacy doc');
      // role mapped into membership + platform marker
      const members = JSON.parse(await readFile(path.join(root, 'orgs', 'default', 'members.json'), 'utf8'));
      expect(members.admin.role).toBe('admin');
      const admin = JSON.parse(await readFile(path.join(root, 'users', 'admin.json'), 'utf8'));
      expect(admin.platform).toBe('super');
      expect(admin.passwordHash).toBe('scrypt$aa$bb');
      // verified backup retained
      const backups = (await readdir(root)).filter((n) => n.startsWith('.migration-backup-'));
      expect(backups.length).toBe(1);
      expect(await readFile(path.join(root, backups[0], 'projects', 'default', 'workitems', 'WI-1.json'), 'utf8')).toContain('legacy item');
      // second init is a no-op (no extra backup, layout unchanged)
      await w.init();
      expect((await readdir(root)).filter((n) => n.startsWith('.migration-backup-')).length).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('T9a: resume after a crash between rename and config upgrade', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nexplan-crash-'));
    try {
      await seedLegacy(root);
      // simulate: rename done, workspace.json still schema 1
      await mkdir(path.join(root, 'orgs', 'default'), { recursive: true });
      const { rename } = await import('node:fs/promises');
      await rename(path.join(root, 'projects'), path.join(root, 'orgs', 'default', 'projects'));
      const w = new Workspace({ root, autoCommit: true });
      await w.init();
      const cfg = JSON.parse(await readFile(path.join(root, 'workspace.json'), 'utf8'));
      expect(cfg.schema).toBe(2);
      expect(JSON.parse(await readFile(path.join(root, 'orgs', 'default', 'members.json'), 'utf8')).admin.role).toBe('admin');
      expect(await readFile(path.join(root, 'orgs', 'default', 'projects', 'default', 'workitems', 'WI-1.json'), 'utf8')).toContain('legacy item');
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('T9b: a conflicting target aborts migration and leaves legacy data intact', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nexplan-conflict-'));
    try {
      await seedLegacy(root);
      // pre-existing non-empty orgs/default/projects makes the rename fail
      await mkdir(path.join(root, 'orgs', 'default', 'projects', 'blocker'), { recursive: true });
      await writeFile(path.join(root, 'orgs', 'default', 'projects', 'blocker', 'x.json'), '{}');
      const w = new Workspace({ root, autoCommit: true });
      await expect(w.init()).rejects.toThrow();
      // legacy layout untouched
      expect(await readFile(path.join(root, 'projects', 'default', 'workitems', 'WI-1.json'), 'utf8')).toContain('legacy item');
      const cfg = JSON.parse(await readFile(path.join(root, 'workspace.json'), 'utf8'));
      expect(cfg.schema).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('dry-run reports without touching data', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nexplan-dry-'));
    try {
      await seedLegacy(root);
      const w = new Workspace({ root, autoCommit: true });
      const res = await w.migrateToOrgs({ dryRun: true });
      expect(res.dryRun).toBe(true);
      expect(res.migrated).toBe(false);
      expect(await readFile(path.join(root, 'projects', 'default', 'workitems', 'WI-1.json'), 'utf8')).toContain('legacy item');
      expect((await readdir(root)).filter((n) => n.startsWith('.migration-backup-')).length).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
