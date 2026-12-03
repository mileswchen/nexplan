import express, { Request, Response, NextFunction } from 'express';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import type http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';
import { Workspace } from '../core/workspace.js';
import { generateSecret } from '../core/auth.js';
import { BugFilter, ListFilter, TestCaseFilter, TestRunFilter, User } from '../core/types.js';

export interface WebServerOptions {
  port?: number;
  host?: string; // bind host; set to '0.0.0.0' (or a LAN IP) to allow other machines in
  root?: string; // workspace root
}

/** Non-internal IPv4 addresses of this machine (for remote-access hints). */
function lanIPv4Addresses(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

async function findPackageRoot(): Promise<string> {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    try {
      await fs.access(path.join(dir, 'package.json'));
      return dir;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return process.cwd();
}

export async function startWebServer(opts: WebServerOptions = {}): Promise<http.Server> {
  const boardRoot = opts.root || process.env.NEXPLAN_BOARD || path.join(process.cwd(), '.nexplan');
  const workspace = new Workspace({
    root: boardRoot,
    agentName: process.env.NEXPLAN_AGENT || 'user',
    autoCommit: true,
  });
  await workspace.init();

  // The web dashboard is authenticated per-request via a signed session cookie for
  // human users. Human users log in with a password; agent identity (MCP/CLI) is
  // unaffected. Anonymous requests may read open projects but cannot write/manage.
  const COOKIE = 'nexplan_session';
  const SESSION_TTL = 60 * 60 * 24 * 7; // 7 days

  const secretFile = path.join(boardRoot, '.web-secret');
  const secret = await (async () => {
    try {
      return (await fs.readFile(secretFile, 'utf8')).trim();
    } catch {
      const s = generateSecret();
      await fs.writeFile(secretFile, s, 'utf8');
      // Never let the signing secret pollute the board's own audit history.
      const ignoreFile = path.join(boardRoot, '.gitignore');
      try {
        await fs.writeFile(ignoreFile, '.web-secret\n', { flag: 'wx' });
      } catch {
        /* ignore file already exists */
      }
      return s;
    }
  })();

  const sign = (data: string) => createHmac('sha256', secret).update(data).digest('hex');
  const makeToken = (userId: string, org?: string) => {
    const body = Buffer.from(JSON.stringify({ uid: userId, org: org ?? null, exp: Date.now() + SESSION_TTL * 1000 })).toString('base64url');
    return `${body}.${sign(body)}`;
  };
  const parseToken = (token: string): { uid: string; org: string | null } | null => {
    const [body, sig] = token.split('.');
    if (!body || !sig || sign(body) !== sig) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString());
      if (!data.uid || data.exp < Date.now()) return null;
      return { uid: data.uid, org: typeof data.org === 'string' ? data.org : null };
    } catch {
      return null;
    }
  };
  const readCookie = (req: Request): string | null => {
    const h = req.headers.cookie;
    if (!h) return null;
    for (const part of h.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === COOKIE) return v.join('=');
    }
    return null;
  };
  const setSession = (res: Response, userId: string, org?: string) => {
    res.setHeader('Set-Cookie', `${COOKIE}=${makeToken(userId, org)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL}`);
  };
  const clearSession = (res: Response) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  };
  const publicUser = (u?: User | null) =>
    u ? { id: u.id, name: u.name, kind: u.kind, role: u.role, platform: u.platform ?? null, mustChangePassword: !!u.mustChangePassword } : null;
  const httpError = (status: number, message: string) => {
    const e = new Error(message) as Error & { status: number };
    e.status = status;
    return e;
  };

  // Resolve the logged-in human user (if any) for this request.
  const webUser = (req: Request): User | null => (req as Request & { webUser?: User | null }).webUser ?? null;
  const requireLogin = (req: Request): User => {
    const u = webUser(req);
    if (!u) throw httpError(401, 'please log in');
    return u;
  };
  const me = (req: Request): string => requireLogin(req).id;

  // Resolve the project store for a request. `?project=<key>` overrides
  // $NEXPLAN_PROJECT, which overrides the workspace default. Access is gated by
  // the project's member roster (and strict mode). Writes require a login.
  /** Resolve the tenant for a request: ?org= > session org > workspace default. */
  async function orgFor(req: Request, write = false): Promise<string> {
    const user = webUser(req);
    const cfg = await workspace.getConfig();
    const org = (req.query.org as string) || (req as Request & { webOrg?: string | null }).webOrg || cfg.defaultOrg || 'default';
    await workspace.assertOrgMember(org, user?.id, { write });
    (req as Request & { orgKey?: string }).orgKey = org;
    return org;
  }

  async function storeFor(req: Request, write = false): Promise<Store> {
    const user = webUser(req);
    if (write && !user) throw httpError(401, 'please log in');
    const org = await orgFor(req, write);
    const key = await workspace.resolveProject((req.query.project as string) || process.env.NEXPLAN_PROJECT, org);
    await workspace.assertProjectAccess(key, user?.id, { write, org });
    return workspace.getStore(key, org);
  }

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const pkgRoot = await findPackageRoot();
  const publicDir = path.join(pkgRoot, 'public');
  app.use(express.static(publicDir));

  // Resolve the logged-in human user for each request (web-only login).
  app.use(async (req, _res, next) => {
    try {
      const token = readCookie(req);
      const sess = token ? parseToken(token) : null;
      const uid = sess?.uid ?? null;
      (req as Request & { webUser?: User | null; webOrg?: string | null }).webUser = uid ? await workspace.getUser(uid) : null;
      (req as Request & { webOrg?: string | null }).webOrg = sess?.org ?? null;
      next();
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------ auth (web login)
  app.get('/api/auth/me', async (req, res) => {
    const user = webUser(req);
    const orgs = user ? await workspace.listOrgsFor(user.id) : [];
    res.json({ user: publicUser(user), orgs, org: (req as Request & { webOrg?: string | null }).webOrg ?? orgs[0]?.key ?? null });
  });

  app.post('/api/session/org', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const org = String(req.body?.org || '');
      await workspace.assertOrgMember(org, user.id, {});
      setSession(res, user.id, org);
      res.json({ ok: true, org });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      const { id, password } = req.body || {};
      const user = await workspace.getUser(String(id || '').trim());
      if (!user || !(await workspace.verifyUserPassword(user.id, String(password || '')))) {
        return res.status(401).json({ error: 'invalid credentials' });
      }
      const orgs = await workspace.listOrgsFor(user.id);
      const org = orgs[0]?.key ?? (await workspace.getConfig()).defaultOrg ?? 'default';
      setSession(res, user.id, org);
      res.json({ ok: true, user: publicUser(user), orgs, org });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    clearSession(res);
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const { password } = req.body || {};
      if (!password || String(password).length < 4) {
        return res.status(400).json({ error: 'password must be at least 4 characters' });
      }
      await workspace.setUserPassword(user.id, String(password));
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------ workspace
  app.get('/api/workspace', async (req, res, next) => {
    try {
      const org = await orgFor(req);
      const cfg = await workspace.getConfig();
      const projects = await workspace.listProjects(org);
      const users = (await workspace.isSuper(webUser(req)?.id)) ? (await workspace.listUsers()).map((u) => publicUser(u)) : [];
      const current = await workspace.resolveProject(undefined, org);
      const orgs = await workspace.listOrgsFor(webUser(req)?.id);
      res.json({ ...cfg, currentProject: current, projects, users, orgs, currentOrg: org });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workspace/default-project', async (req, res, next) => {
    try {
      const org = await orgFor(req);
      await workspace.assertAdmin(requireLogin(req).id, org);
      await workspace.setDefaultProject(req.body.key, org);
      res.json({ ok: true, defaultProject: req.body.key });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workspace/enforce-permissions', async (req, res, next) => {
    try {
      await workspace.assertAdmin(requireLogin(req).id);
      await workspace.setEnforcePermissions(Boolean(req.body.value));
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------ projects
  app.get('/api/projects', async (req, res, next) => {
    try {
      res.json(await workspace.listProjects(await orgFor(req)));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/projects/stats', async (req, res, next) => {
    try {
      res.json(await workspace.projectsStats(await orgFor(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/projects', async (req, res, next) => {
    try {
      const org = await orgFor(req);
      await workspace.assertAdmin(requireLogin(req).id, org);
      const { key, name, description, members } = req.body;
      res.status(201).json(await workspace.createProject({ key, name, description, members, org }));
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/projects/:key', async (req, res, next) => {
    try {
      const org = await orgFor(req);
      await workspace.assertAdmin(requireLogin(req).id, org);
      // `newKey` renames the project (and moves its data directory); the other
      // fields are display metadata. The response carries the resulting key so
      // the dashboard can follow the rename.
      const { newKey, name, description, members } = req.body;
      res.json(await workspace.updateProjectFull(req.params.key, { newKey, name, description, members }, org));
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/projects/:key', async (req, res, next) => {
    try {
      const org = await orgFor(req);
      await workspace.assertAdmin(requireLogin(req).id, org);
      await workspace.deleteProject(req.params.key, org);
      res.json({ ok: true, key: req.params.key });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------ organizations
  app.get('/api/orgs', async (req, res, next) => {
    try {
      res.json(await workspace.listOrgsFor(webUser(req)?.id));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/admin/orgs', async (req, res, next) => {
    try {
      if (!(await workspace.isSuper(requireLogin(req).id))) throw httpError(403, 'platform admin role required');
      res.json(await workspace.listAllOrgs());
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/orgs', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const { key, name } = req.body || {};
      res.status(201).json(await workspace.createOrg({ key: String(key || ''), name }, user.id));
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/orgs/:key', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const { name, status, newKey, settings } = req.body || {};
      let meta = await workspace.getOrg(req.params.key);
      if (!meta) throw httpError(404, `org not found: ${req.params.key}`);
      if (newKey) meta = await workspace.renameOrg(req.params.key, String(newKey), user.id);
      if (status) meta = await workspace.setOrgStatus(meta.key, status, user.id);
      if (name !== undefined) {
        if (!(await workspace.isSuper(user.id))) await workspace.assertOrgAdmin(meta.key, user.id);
        meta = await workspace.updateOrgMeta({ ...meta, name: String(name).trim() || meta.name }, user.id);
      }
      if (settings && typeof settings === 'object') {
        await workspace.assertOrgAdmin(meta.key, user.id);
        if (settings.testPolicy) {
          await workspace.setTestPolicy(settings.testPolicy, { org: meta.key, actor: user.id });
        }
        meta = (await workspace.getOrg(meta.key)) as typeof meta;
      }
      res.json(meta);
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/orgs/:key/members', async (req, res, next) => {
    try {
      await workspace.assertOrgMember(req.params.key, requireLogin(req).id, {});
      const members = await workspace.getMembers(req.params.key);
      res.json(Object.entries(members).map(([id, m]) => ({ id, ...m })));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/orgs/:key/members', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const { id, role, name, createAccount, password } = req.body || {};
      res.status(201).json(
        await workspace.inviteMember(
          req.params.key,
          { id: String(id || ''), role, name, createAccount: Boolean(createAccount), password },
          user.id,
        ),
      );
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/orgs/:key/audit', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      await workspace.assertOrgAdmin(req.params.key, user.id);
      res.json(await workspace.listOrgAudit(req.params.key, Number(req.query.limit) || 200));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/admin/audit', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      if (!(await workspace.isSuper(user.id))) throw httpError(403, 'platform admin role required');
      res.json(await workspace.listPlatformAudit(Number(req.query.limit) || 200));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/orgs/:key/projects/:project/transfer', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const { targetOrg } = req.body || {};
      res.json(await workspace.transferProject(req.params.key, req.params.project, String(targetOrg || ''), user.id));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/orgs/:key/shares', async (req, res, next) => {
    try {
      await workspace.assertOrgAdmin(req.params.key, requireLogin(req).id);
      res.json(await workspace.listShares(req.params.key));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/orgs/:key/projects/:project/docs/:slug/share', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      res.status(201).json(
        await workspace.createShare(req.params.key, req.params.project, req.params.slug, Number(req.body?.ttlHours) || 24, user.id),
      );
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/orgs/:key/shares/:token', async (req, res, next) => {
    try {
      await workspace.revokeShare(req.params.key, req.params.token, requireLogin(req).id);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // F14 public read-only share: no session, token-scoped, expiring, audited.
  app.get('/api/shared/:token', async (req, res, next) => {
    try {
      const hit = await workspace.resolveShare(req.params.token);
      if (!hit) throw httpError(404, 'share not found');
      const doc = await workspace.getStore(hit.share.project, hit.org).getDoc(hit.share.slug);
      if (!doc) throw new Error('doc not found');
      await workspace.auditPlatform('shared.access', { org: hit.org, target: `${hit.share.project}/${hit.share.slug}` });
      res.json({ org: hit.org, project: hit.share.project, slug: doc.slug, title: doc.meta.title, version: doc.meta.version, content: doc.content, expiresAt: hit.share.expiresAt });
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/orgs/:key/usage', async (req, res, next) => {
    try {
      await workspace.assertOrgAdmin(req.params.key, requireLogin(req).id);
      res.json(await workspace.orgUsage(req.params.key));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/admin/usage', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      if (!(await workspace.isSuper(user.id))) throw httpError(403, 'platform admin role required');
      const out = [];
      for (const key of await workspace.listOrgKeys()) out.push(await workspace.orgUsage(key));
      res.json(out);
    } catch (e) {
      next(e);
    }
  });

  // F16: stream a tar.gz of the whole org (super or own org admin; any status).
  app.get('/api/orgs/:key/export', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      const dir = await workspace.assertOrgExport(req.params.key, user.id);
      await workspace.auditPlatform('org.export', { actor: user.id, org: req.params.key });
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="${req.params.key}-${Date.now()}.tar.gz"`);
      const tar = spawn('tar', ['-czf', '-', '-C', dir, '.']);
      tar.stdout.pipe(res);
      tar.stderr.on('data', () => { /* ignore warnings */ });
      tar.on('error', (e) => next(e));
      tar.on('close', (code) => { if (code !== 0 && !res.headersSent) next(new Error('export failed')); else res.end(); });
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/orgs/:key/members/:uid', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      res.json(await workspace.setMember(req.params.key, req.params.uid, req.body?.role || 'member', user.id));
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/orgs/:key/members/:uid', async (req, res, next) => {
    try {
      const user = requireLogin(req);
      await workspace.removeMember(req.params.key, req.params.uid, user.id);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------ users
  app.get('/api/users', async (_req, res, next) => {
    try {
      res.json((await workspace.listUsers()).map((u) => publicUser(u)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/users', async (req, res, next) => {
    try {
      await workspace.assertAdmin(requireLogin(req).id);
      const { id, name, kind, role, password } = req.body;
      res.status(201).json(publicUser(await workspace.createUser({ id, name, kind, role, password })));
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/users/:id', async (req, res, next) => {
    try {
      await workspace.assertAdmin(requireLogin(req).id);
      const { name, kind, role, password } = req.body;
      res.json(publicUser(await workspace.updateUser(req.params.id, { name, kind, role, password })));
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/users/:id', async (req, res, next) => {
    try {
      await workspace.assertAdmin(requireLogin(req).id);
      await workspace.deleteUser(req.params.id);
      res.json({ ok: true, id: req.params.id });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------ work items
  app.get('/api/board', async (req, res, next) => {
    try {
      const org = await orgFor(req);
      const key = await workspace.resolveProject((req.query.project as string) || process.env.NEXPLAN_PROJECT, org);
      await workspace.assertProjectAccess(key, webUser(req)?.id, { org });
      res.json(await workspace.summary(key, org));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/workitems', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const { status, type, priority, assignee, tags, query, limit, parent, depth, tree } = req.query;
      const filter = {
        status: status ? String(status).split(',') : undefined,
        type: type ? String(type).split(',') : undefined,
        priority: priority ? String(priority).split(',') : undefined,
        assignee: assignee ? String(assignee) : undefined,
        tags: tags ? String(tags).split(',') : undefined,
        query: query ? String(query) : undefined,
        // `parent=top` asks for top-level items; `parent=WI-3` for its subtasks.
        parent: parent === undefined ? undefined : String(parent) === 'top' ? null : String(parent),
        depth: depth ? Number(depth) : undefined,
        limit: limit ? Number(limit) : undefined,
      } as unknown as ListFilter;
      // `tree=1` returns the same filter as an attached forest (nodes with
      // childNodes / childProgress) instead of a flat list.
      if (tree === '1' || tree === 'true') return res.json(await store.listWorkItemTrees(filter));
      res.json(await store.listWorkItems(filter));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/workitems/:id', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const item = await store.getWorkItem(req.params.id);
      if (!item) return res.status(404).json({ error: 'work item not found' });
      // Derived hierarchy context: breadcrumb, direct subtasks and rollups, so
      // the detail view renders the attachment relation in one round trip.
      if (req.query.tree === '1' || req.query.tree === 'true') {
        const node = await store.getWorkItemTree(req.params.id);
        return res.json(node);
      }
      const path = await store.workItemPath(req.params.id);
      const children = await store.listWorkItems({ parent: req.params.id });
      res.json({
        ...item,
        depth: path?.depth ?? 1,
        overCap: path?.overCap ?? false,
        ancestors: path?.ancestors ?? [],
        childNodes: children,
      });
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/workitems/:id/tree', async (req, res, next) => {
    try {
      const node = await (await storeFor(req)).getWorkItemTree(req.params.id);
      if (!node) return res.status(404).json({ error: 'work item not found' });
      res.json(node);
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workitems', async (req, res, next) => {
    try {
      const store = await storeFor(req, true);
      const items = Array.isArray(req.body) ? req.body : [req.body];
      const created = [];
      for (const it of items) created.push(await store.createWorkItem({ ...it, author: me(req) }));
      res.status(201).json(created);
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/workitems/:id', async (req, res, next) => {
    try {
      const { author: _author, ...patch } = req.body;
      res.json(await (await storeFor(req, true)).updateWorkItem(req.params.id, patch, me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workitems/:id/claim', async (req, res, next) => {
    try {
      const { assignee, status } = req.body;
      res.json(await (await storeFor(req, true)).claimWorkItem(req.params.id, assignee || me(req), status ?? 'in_progress', me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workitems/:id/complete', async (req, res, next) => {
    try {
      const { note, closeLinkedBugs, force } = req.body;
      const org = await orgFor(req);
      const key = await workspace.resolveProject((req.query.project as string) || process.env.NEXPLAN_PROJECT, org);
      res.json(
        await workspace.completeWorkItem(key, req.params.id, {
          note,
          closeLinkedBugs,
          force: Boolean(force),
          author: me(req),
          org,
        }),
      );
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workitems/:id/note', async (req, res, next) => {
    try {
      const { body } = req.body;
      res.json(await (await storeFor(req, true)).addWorkItemNote(req.params.id, body, me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workitems/:id/decompose', async (req, res, next) => {
    try {
      const { children } = req.body;
      res.json(await (await storeFor(req, true)).decomposeWorkItem(req.params.id, children ?? [], me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/workitems/:id/move', async (req, res, next) => {
    try {
      const { parent } = req.body;
      // `parent: null` (or omitted) promotes the item to the top level.
      const target = parent === undefined || parent === '' || parent === 'top' || parent === null ? null : String(parent);
      res.json(await (await storeFor(req, true)).moveWorkItem(req.params.id, target, me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/workitems/:id', async (req, res, next) => {
    try {
      // Delete is restricted to the item's creator or an admin (see
      // Workspace.deleteWorkItem), and here additionally requires a login.
      const actor = me(req);
      const org = await orgFor(req);
      const key = await workspace.resolveProject((req.query.project as string) || process.env.NEXPLAN_PROJECT, org);
      await workspace.deleteWorkItem(key, req.params.id, actor, org);
      res.json({ ok: true, id: req.params.id });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------------ bugs
  app.get('/api/bugs', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const { status, severity, assignee, query, limit } = req.query;
      const bugs = await store.listBugs({
        status: status ? String(status).split(',') : undefined,
        severity: severity ? String(severity).split(',') : undefined,
        assignee: assignee ? String(assignee) : undefined,
        query: query ? String(query) : undefined,
        limit: limit ? Number(limit) : undefined,
      } as unknown as BugFilter);
      res.json(bugs);
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/bugs', async (req, res, next) => {
    try {
      const b = await (await storeFor(req, true)).createBug({ ...req.body, author: me(req) });
      res.status(201).json(b);
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/bugs/:id', async (req, res, next) => {
    try {
      const { author: _author, ...patch } = req.body;
      res.json(await (await storeFor(req, true)).updateBug(req.params.id, patch, me(req)));
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------- project plans (gantt)
  // Unlike the other entities (query-param `?project=`), plans carry the
  // project in the path per the plans design doc §4: /api/projects/:key/plans.
  async function planStore(req: Request, write: boolean): Promise<Store> {
    const user = webUser(req);
    if (write && !user) throw httpError(401, 'please log in');
    const org = await orgFor(req, write);
    const key = req.params.key;
    if (!(await workspace.getProject(key, org))) throw httpError(404, `project not found: ${key}`);
    await workspace.assertProjectAccess(key, user?.id, { write, org });
    return workspace.getStore(key, org);
  }

  app.get('/api/projects/:key/plans', async (req, res, next) => {
    try {
      res.json(await (await planStore(req, false)).listPlanViews());
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/projects/:key/plans', async (req, res, next) => {
    try {
      const { author: _author, ...input } = req.body;
      res.status(201).json(await (await planStore(req, true)).createPlan({ ...input, author: me(req) }));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/projects/:key/plans/:id', async (req, res, next) => {
    try {
      const plan = await (await planStore(req, false)).getPlanView(req.params.id);
      if (!plan) return res.status(404).json({ error: 'plan not found' });
      res.json(plan);
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/projects/:key/plans/:id', async (req, res, next) => {
    try {
      const { author: _author, ...patch } = req.body;
      res.json(await (await planStore(req, true)).updatePlan(req.params.id, patch, me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/projects/:key/plans/:id/tasks', async (req, res, next) => {
    try {
      const { author: _author, ...task } = req.body;
      const plan = await (await planStore(req, true)).addPlanTask(req.params.id, task, me(req));
      res.status(201).json(plan.tasks.at(-1));
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/projects/:key/plans/:id/tasks/:taskId', async (req, res, next) => {
    try {
      const { author: _author, ...patch } = req.body;
      const plan = await (await planStore(req, true)).updatePlanTask(req.params.id, req.params.taskId, patch, me(req));
      res.json(plan.tasks.find((t) => t.id === req.params.taskId));
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/projects/:key/plans/:id/tasks/:taskId', async (req, res, next) => {
    try {
      const plan = await (await planStore(req, true)).removePlanTask(req.params.id, req.params.taskId, me(req));
      res.json({ ok: true, id: req.params.taskId, taskCount: plan.tasks.length });
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------------------------ docs
  app.get('/api/docs', async (req, res, next) => {
    try {
      res.json(await (await storeFor(req)).listDocs());
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/docs/:slug', async (req, res, next) => {
    try {
      const doc = await (await storeFor(req)).getDoc(req.params.slug);
      if (!doc) return res.status(404).json({ error: 'doc not found' });
      res.json(doc);
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/docs/:slug/history', async (req, res, next) => {
    try {
      res.json(await (await storeFor(req)).docHistory(req.params.slug));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/docs/:slug/diff', async (req, res, next) => {
    try {
      const { shaA, shaB } = req.query;
      res.json({ diff: await (await storeFor(req)).docDiff(req.params.slug, String(shaA), String(shaB)) });
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/docs/:slug/comments', async (req, res, next) => {
    try {
      res.json(await (await storeFor(req)).listDocComments(req.params.slug));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/docs/:slug/comments', async (req, res, next) => {
    try {
      const { body } = req.body;
      if (!body || !String(body).trim()) return res.status(400).json({ error: 'comment body required' });
      // Commenting requires a project member or admin (the write gate).
      res.status(201).json(await (await storeFor(req, true)).addDocComment(req.params.slug, String(body), me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/docs', async (req, res, next) => {
    try {
      const { author: _author, ...input } = req.body;
      res.status(201).json(await (await storeFor(req, true)).createDoc({ ...input, author: me(req) }));
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/docs/:slug', async (req, res, next) => {
    try {
      const { author: _author, ...patch } = req.body;
      res.json(await (await storeFor(req, true)).updateDoc(req.params.slug, patch, me(req)));
    } catch (e) {
      next(e);
    }
  });

  // ------------------------------------------------- test cases & test runs

  app.get('/api/testcases', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const { status, type, priority, workItem, bug, tags, automated, lastResult, query, limit } = req.query;
      const cases = await store.listTestCases({
        status: status ? String(status).split(',') : undefined,
        type: type ? String(type).split(',') : undefined,
        priority: priority ? String(priority).split(',') : undefined,
        workItem: workItem ? String(workItem) : undefined,
        bug: bug ? String(bug) : undefined,
        tags: tags ? String(tags).split(',') : undefined,
        automated: automated === undefined ? undefined : String(automated) === 'true',
        lastResult: lastResult ? (String(lastResult) as never) : undefined,
        query: query ? String(query) : undefined,
        limit: limit ? Number(limit) : undefined,
      } as unknown as TestCaseFilter);
      res.json(cases);
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/testcases', async (req, res, next) => {
    try {
      const store = await storeFor(req, true);
      const items = Array.isArray(req.body) ? req.body : [req.body];
      const created = [];
      for (const item of items) created.push(await store.createTestCase({ ...item, author: me(req) }));
      res.status(201).json(created);
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/testcases/:id', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const testCase = await store.getTestCase(req.params.id);
      if (!testCase) return res.status(404).json({ error: 'test case not found' });
      const runs = await store.listTestRuns({
        caseId: req.params.id,
        limit: req.query.limit ? Number(req.query.limit) : 50,
        // Archived (cold) runs are merged unless the caller opts out.
        includeArchived: req.query.hotOnly === 'true' ? false : undefined,
        since: req.query.from ? String(req.query.from) : undefined,
        until: req.query.to ? String(req.query.to) : undefined,
      });
      res.json({ testCase, runs });
    } catch (e) {
      next(e);
    }
  });

  app.patch('/api/testcases/:id', async (req, res, next) => {
    try {
      const { author: _author, ...patch } = req.body;
      res.json(await (await storeFor(req, true)).updateTestCase(req.params.id, patch, me(req)));
    } catch (e) {
      next(e);
    }
  });

  app.delete('/api/testcases/:id', async (req, res, next) => {
    try {
      const actor = me(req);
      const key = await workspace.resolveProject((req.query.project as string) || process.env.NEXPLAN_PROJECT);
      const force = req.query.force === '1' || req.query.force === 'true' || Boolean(req.body?.force);
      res.json(await workspace.deleteTestCase(key, req.params.id, actor, { force }));
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/testruns', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const { caseId, result, build, batch, environment, workItem, executedBy, from, to, hotOnly, limit } = req.query;
      res.json(
        await store.listTestRuns({
          caseId: caseId ? String(caseId) : undefined,
          result: result ? (String(result).split(',') as never) : undefined,
          build: build ? String(build) : undefined,
          batch: batch ? String(batch) : undefined,
          environment: environment ? String(environment) : undefined,
          workItem: workItem ? String(workItem) : undefined,
          executedBy: executedBy ? String(executedBy) : undefined,
          since: from ? String(from) : undefined,
          until: to ? String(to) : undefined,
          includeArchived: hotOnly === undefined ? undefined : String(hotOnly) !== 'true',
          limit: limit ? Number(limit) : undefined,
        } as TestRunFilter),
      );
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/testruns', async (req, res, next) => {
    try {
      const store = await storeFor(req, true);
      const actor = me(req);
      const body = req.body ?? {};
      const items = Array.isArray(body) ? body : Array.isArray(body.runs) ? body.runs : [body];
      const results = await store.recordTestRuns(
        items.map((run: Record<string, unknown>) => ({
          ...(run as object),
          batch: (run.batch as string) ?? (body.batch as string),
          author: actor,
          createBugOnFailure: body.createBugOnFailure !== false,
          verifyBugs: body.verifyBugs === true,
          autoCreateCase: body.autoCreateCase !== false,
        })) as never,
      );
      res.status(201).json({
        runs: results.map((r) => r.run),
        createdBugs: results.flatMap((r) => r.createdBugs),
        updatedBugs: results.flatMap((r) => r.updatedBugs),
      });
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/testreport', async (req, res, next) => {
    try {
      const store = await storeFor(req);
      const key = await workspace.resolveProject((req.query.project as string) || process.env.NEXPLAN_PROJECT);
      const { batch, build, workItem, from, to, hotOnly } = req.query;
      const report = await store.testReport({
        batch: batch ? String(batch) : undefined,
        build: build ? String(build) : undefined,
        workItem: workItem ? String(workItem) : undefined,
        since: from ? String(from) : undefined,
        until: to ? String(to) : undefined,
        includeArchived: hotOnly === undefined ? undefined : String(hotOnly) !== 'true',
      });
      res.json({ ...report, projectKey: key });
    } catch (e) {
      next(e);
    }
  });

  // ----------------------------------------------------------------- archive

  app.get('/api/testarchive', async (req, res, next) => {
    try {
      res.json(await (await storeFor(req)).archiveStatus());
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/testarchive', async (req, res, next) => {
    try {
      const store = await storeFor(req, true);
      const { dryRun, before, keep } = req.body ?? {};
      res.json(
        await store.archiveRuns({
          dryRun: Boolean(dryRun),
          before: before ? String(before) : undefined,
          keep: keep === undefined || keep === null || keep === '' ? undefined : Number(keep),
        }),
      );
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/testarchive/restore', async (req, res, next) => {
    try {
      const bundle = String(req.body?.bundle ?? '').trim();
      if (!bundle) return res.status(400).json({ error: 'bundle required' });
      res.json(await (await storeFor(req, true)).restoreArchive(bundle));
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/testarchive/reindex', async (req, res, next) => {
    try {
      res.json(await (await storeFor(req, true)).reindexArchive());
    } catch (e) {
      next(e);
    }
  });

  // F14 public share viewer (no auth): a standalone read-only page.
  app.get('/shared/:token', (_req, res) => {
    res.sendFile(path.join(publicDir, 'shared.html'));
  });

  // fallthrough (SPA routing)
  app.get('*', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    // Tenant isolation: missing and forbidden look identical from outside.
    let status = err.status ?? 500;
    if (!err.status) {
      if (/not found/.test(err.message)) status = 404;
      else if (/invalid (org|project) key/.test(err.message)) status = 400;
      else if (/suspended|read-only|admin role|platform admin|no access|not a member|not registered|last org admin|cannot complete/.test(err.message)) status = 403;
    }
    res.status(status).json({ error: err.message });
  });

  const port = opts.port ?? Number(process.env.PORT ?? 3344);
  const host = opts.host ?? process.env.HOST ?? '127.0.0.1';
  const remote = !['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase());
  const server = app.listen(port, host, () => {
    const bound = server.address();
    const actualPort = typeof bound === 'object' && bound ? bound.port : port;
    process.stdout.write(`\n  NexPlan dashboard → http://127.0.0.1:${actualPort}\n`);
    if (remote) {
      // Bound to all interfaces (or a LAN IP): print every address other
      // machines on the network can use to open the dashboard.
      for (const ip of lanIPv4Addresses()) {
        process.stdout.write(`  LAN access        → http://${ip}:${actualPort}\n`);
      }
      process.stdout.write(`  (bound to ${host} — anyone on your network can reach the login page;\n`);
      process.stdout.write(`   change the default admin password: nexplan user password admin <pw>)\n`);
    }
    process.stdout.write(`  workspace: ${boardRoot}\n\n`);
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Expose the server so tests (and embedders) can await the real port.
  (server as http.Server & { nexplanWorkspace?: Workspace }).nexplanWorkspace = workspace;
  return server;
}

// Allow direct execution (`node dist/web/server.js`, `tsx src/web/server.ts`)
// without affecting the CLI's `web` command, which imports and calls
// `startWebServer` itself.
const here = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(here)) {
  startWebServer().catch((err) => {
    process.stderr.write(`[nexplan] web server failed: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
