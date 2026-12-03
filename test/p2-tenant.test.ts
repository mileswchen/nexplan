import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Workspace } from '../src/core/workspace.js';

let dir: string;
let ws: Workspace;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nexplan-p2-'));
  ws = new Workspace({ root: dir, agentName: 'test-agent', autoCommit: true });
  await ws.init();
  await ws.createUser({ id: 'alice', role: 'member' });
  await ws.createUser({ id: 'bob', role: 'member' });
  await ws.createOrg({ key: 'acme', name: 'Acme' }, 'admin');
  await ws.createOrg({ key: 'globex', name: 'Globex' }, 'admin');
  await ws.setMember('acme', 'alice', 'member', 'admin');
  await ws.setMember('globex', 'bob', 'member', 'admin');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function treeHash(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string) => {
    for (const name of (await readdir(d)).sort()) {
      const p = path.join(d, name);
      if ((await stat(p)).isDirectory()) await walk(p);
      else out[path.relative(root, p)] = createHash('sha256').update(await readFile(p)).digest('hex');
    }
  };
  await walk(root);
  return out;
}

async function seedProject(org: string) {
  await ws.createProject({ key: 'api', name: 'API', org });
  const store = ws.getStore('api', org);
  await store.createWorkItem({ title: 'movable item', author: 'alice' });
  await store.createDoc({ slug: 'target', title: 'Target', body: '# target', author: 'alice' });
  await store.createDoc({ slug: 'source', title: 'Source', body: `see nexplan://${org}/api/doc/target for details`, author: 'alice' });
  await ws.updateProject('api', { members: ['alice'] }, org);
  return store;
}

describe('P2 F13 cross-org project transfer', () => {
  it('moves the Store zero-loss, rewrites three-segment links, syncs roster', async () => {
    const store = await seedProject('acme');
    const before = await treeHash(path.join(dir, 'orgs', 'acme', 'projects', 'api'));
    const countersBefore = await readFile(path.join(dir, 'orgs', 'acme', 'projects', 'api', '.counters.json'), 'utf8');
    const res = await ws.transferProject('acme', 'api', 'globex', 'admin');
    expect(res.membersAdded).toEqual(['alice']);
    expect(res.linksRewritten).toBe(1);
    const after = await treeHash(path.join(dir, 'orgs', 'globex', 'projects', 'api'));
    // link rewrite changes exactly the source doc; everything else byte-identical
    const changed = Object.keys(after).filter((k) => after[k] !== before[k]);
    expect(changed.length).toBe(1);
    expect(changed[0]).toContain('source');
    const moved = ws.getStore('api', 'globex');
    expect((await moved.listWorkItems()).map((w) => w.title)).toEqual(['movable item']);
    expect((await moved.getDoc('source'))!.content).toContain('nexplan://globex/api/doc/target');
    expect(await readFile(path.join(dir, 'orgs', 'globex', 'projects', 'api', '.counters.json'), 'utf8')).toBe(countersBefore);
    expect(await ws.getProject('api', 'acme')).toBeNull();
    expect((await ws.getMembers('globex')).alice.role).toBe('member');
    expect((await ws.getMembers('acme')).alice.role).toBe('member'); // source untouched
    expect((await ws.listPlatformAudit()).some((e) => e.action === 'org.transfer')).toBe(true);
    void store;
  });

  it('guards: super only, distinct active orgs, no key collision', async () => {
    await seedProject('acme');
    await expect(ws.transferProject('acme', 'api', 'globex', 'alice')).rejects.toThrow(/platform admin/);
    await expect(ws.transferProject('acme', 'api', 'acme', 'admin')).rejects.toThrow(/same/);
    await ws.createProject({ key: 'api', org: 'globex' });
    await expect(ws.transferProject('acme', 'api', 'globex', 'admin')).rejects.toThrow(/already exists/);
    await ws.setOrgStatus('globex', 'suspended', 'admin');
    await expect(ws.transferProject('acme', 'api', 'globex', 'admin')).rejects.toThrow(/suspended/);
    // source intact after all refusals
    expect((await ws.getStore('api', 'acme').listWorkItems()).length).toBe(1);
  });
});

describe('P2 F14 expiring read-only shares', () => {
  it('create → resolve → revoke; expiry and suspended org invalidate', async () => {
    await seedProject('acme');
    await expect(ws.createShare('acme', 'api', 'target', 24, 'alice')).rejects.toThrow(/org admin/);
    const share = await ws.createShare('acme', 'api', 'target', 24, 'admin');
    expect(share.token).toMatch(/^[0-9a-f]{24}$/);
    const hit = await ws.resolveShare(share.token);
    expect(hit?.org).toBe('acme');
    expect((await ws.getStore(hit!.share.project, hit!.org).getDoc(hit!.share.slug))!.meta.title).toBe('Target');
    // expiry
    const sharesFile = path.join(dir, 'orgs', 'acme', 'shares.json');
    const shares = JSON.parse(await readFile(sharesFile, 'utf8'));
    shares[share.token].expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(sharesFile, JSON.stringify(shares), 'utf8');
    expect(await ws.resolveShare(share.token)).toBeNull();
    // restore then revoke
    shares[share.token].expiresAt = new Date(Date.now() + 3600_000).toISOString();
    await writeFile(sharesFile, JSON.stringify(shares), 'utf8');
    await ws.revokeShare('acme', share.token, 'admin');
    expect(await ws.resolveShare(share.token)).toBeNull();
    // suspended org invalidates even live shares
    const live = await ws.createShare('acme', 'api', 'target', 24, 'admin');
    await ws.setOrgStatus('acme', 'suspended', 'admin');
    expect(await ws.resolveShare(live.token)).toBeNull();
    const audit = await ws.listOrgAudit('acme');
    expect(audit.some((e) => e.action === 'share.create')).toBe(true);
    expect(audit.some((e) => e.action === 'share.revoke')).toBe(true);
  });
});

describe('P2 F15 usage report', () => {
  it('counts match the Store and include members/bytes/shares', async () => {
    await seedProject('acme');
    await ws.createShare('acme', 'api', 'target', 24, 'admin');
    const u = await ws.orgUsage('acme');
    expect(u.projects.map((p) => p.key).sort()).toEqual(['api', 'default']);
    const api = u.projects.find((p) => p.key === 'api')!;
    expect(api.summary.totalWorkItems).toBe(1);
    expect(api.summary.docs).toBe(2);
    expect(u.members).toBe(2); // admin + alice
    expect(u.shares).toBe(1);
    expect(u.bytes).toBeGreaterThan(0);
    await expect(ws.orgUsage('nope')).rejects.toThrow(/org not found/);
  });
});

describe('P2 F16/D6 purge of soft-deleted orgs', () => {
  it('respects the retention window, backs up first, never touches active orgs', async () => {
    await ws.createOrg({ key: 'oldco', name: 'Old' }, 'admin');
    await ws.setOrgStatus('oldco', 'deleted', 'admin');
    // too recent → refused
    expect((await ws.purgeDeletedOrgs(['oldco', 'acme'], 30)).purged).toEqual([]);
    // age it past the window
    const metaFile = path.join(dir, 'orgs', 'oldco', 'org.json');
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    meta.updatedAt = new Date(Date.now() - 40 * 86400_000).toISOString();
    await writeFile(metaFile, JSON.stringify(meta), 'utf8');
    const before = await treeHash(path.join(dir, 'orgs', 'oldco'));
    const res = await ws.purgeDeletedOrgs(['oldco', 'acme'], 30);
    expect(res.purged).toEqual(['oldco']); // active acme never purged
    expect(await treeHash(path.join(res.backupDir, 'oldco'))).toEqual(before);
    expect(await ws.getOrg('oldco')).toBeNull();
    expect((await ws.getConfig()).orgs).not.toContain('oldco');
    expect((await ws.getConfig()).orgs).toContain('acme');
    expect((await ws.listPlatformAudit()).some((e) => e.action === 'org.purge')).toBe(true);
  });
});
