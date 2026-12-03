import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Git } from './git.js';
import { Store } from './store.js';
import { NOW } from './frontmatter.js';
import { hashPassword, verifyPassword } from './auth.js';
import {
  ArchivePolicy,
  DEFAULT_ARCHIVE_POLICY,
  DEFAULT_TEST_POLICY,
  OrgMeta,
  OrgMember,
  AuditEvent,
  DocShare,
  OrgStatus,
  Project,
  ProjectSummary,
  TestCase,
  TestPolicy,
  TestPolicyOverride,
  User,
  UserKind,
  UserRole,
  WorkItem,
  WorkItemVerification,
} from './types.js';

export interface WorkspaceOptions {
  root: string;
  agentName?: string;
  autoCommit?: boolean;
}

export interface WorkspaceConfig {
  /** 2 = multi-org layout (orgs/<org>/projects/…). Absent/1 = legacy single board. */
  schema?: 1 | 2;
  defaultOrg?: string;
  orgs?: string[]; // org keys, in creation order (schema 2)
  defaultProject: string;
  projects: string[]; // project keys, in creation order (legacy schema 1)
  createdAt: string;
  enforcePermissions: boolean; // when true, writes require a non-viewer member
  /** Workspace-wide default test policy; projects may override it. */
  testPolicy?: TestPolicyOverride;
}

const DEFAULT_PROJECT_KEY = 'default';
const DEFAULT_ORG_KEY = 'default';
const KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
/** Sync path-safety gate: org/project keys double as directory names. */
function assertKeySync(key: string, kind: 'org' | 'project'): void {
  if (!key || !KEY_RE.test(key)) throw new Error(`invalid ${kind} key: "${key}" (use [a-zA-Z0-9_-])`);
}
const DEFAULT_USER_ROLES: UserRole[] = ['admin', 'member', 'viewer'];
const DEFAULT_ADMIN_ID = 'admin';
const DEFAULT_ADMIN_PASSWORD = 'admin';

/**
 * A Workspace hosts multiple projects (each a per-project board backed by the
 * Store) and a registry of users (humans + agents) with roles.
 *
 * Layout under `root` (a single git repo):
 *   workspace.json       workspace metadata (default project, project list)
 *   users/<id>.json      user registry
 *   projects/<key>/      each project: project.json + workitems/bugs/docs
 */
export class Workspace {
  readonly root: string;
  agentName: string;
  private git: Git;
  private autoCommit: boolean;
  private stores = new Map<string, Store>();
  /** Layout flags refreshed on every config load; keep sync path helpers cheap. */
  private orgLayout = false;
  private defaultOrgKey = DEFAULT_ORG_KEY;

  constructor(opts: WorkspaceOptions) {
    this.root = path.resolve(opts.root);
    this.agentName = opts.agentName ?? 'user';
    this.autoCommit = opts.autoCommit ?? true;
    this.git = new Git(this.root);
  }

  // ------------------------------------------------------------ lifecycle

  async init(): Promise<void> {
    // Only the user registry is pre-created; project dirs are created by the
    // migration / createProject so a crashed-migration resume is not confused
    // by an empty legacy projects/ dir.
    const usersDir = path.join(this.root, 'users');
    await fs.mkdir(usersDir, { recursive: true });
    await this.git.init({ atCwd: true });

    if (!(await this.exists(path.join(this.root, 'workspace.json')))) {
      const cfg: WorkspaceConfig = {
        defaultProject: DEFAULT_PROJECT_KEY,
        projects: [],
        createdAt: NOW(),
        enforcePermissions: false,
      };
      await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    }

    // Best-effort migration of a legacy single-board (data at the workspace
    // root, before projects existed) into projects/default.
    await this.migrateLegacy();

    await this.ensureAdminExists();
    // Upgrade legacy single-board data into orgs/default (zero-loss, idempotent).
    // Runs before ensureDefaultProject so a crashed mid-migration resume does
    // not re-create a legacy projects/ dir that would block the rename.
    await this.migrateToOrgs({ dryRun: process.env.NEXPLAN_MIGRATE_DRYRUN === '1' });
    await this.ensureDefaultProject();
    await this.commitMeta('workspace: init');
  }

  private async migrateLegacy(): Promise<void> {
    const projectsDir = path.join(this.root, 'projects');
    if (await this.exists(path.join(projectsDir, DEFAULT_PROJECT_KEY))) return;
    // Await each exists() — a Promise is truthy, so filter() with an async
    // predicate would never yield an empty list.
    const legacyDirs: string[] = [];
    for (const d of ['workitems', 'bugs', 'docs', 'testcases', 'testruns']) {
      if (await this.exists(path.join(this.root, d))) legacyDirs.push(d);
    }
    if (!legacyDirs.length) return;
    const dest = path.join(projectsDir, DEFAULT_PROJECT_KEY);
    await fs.mkdir(dest, { recursive: true });
    for (const d of legacyDirs) {
      const src = path.join(this.root, d);
      if (await this.exists(src)) await fs.rename(src, path.join(dest, d));
    }
    const legacyMeta = path.join(this.root, 'nexplan.json');
    if (await this.exists(legacyMeta)) await fs.rename(legacyMeta, path.join(dest, 'nexplan.json'));
    // Record the migrated project in its project.json and the workspace list.
    await this.writeJson(path.join(dest, 'project.json'), this.makeProject(DEFAULT_PROJECT_KEY, 'Default'));
    const cfg = await this.loadConfig();
    if (!cfg.projects.includes(DEFAULT_PROJECT_KEY)) cfg.projects.unshift(DEFAULT_PROJECT_KEY);
    cfg.defaultProject = DEFAULT_PROJECT_KEY;
    await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    await this.commitAll('workspace: migrate legacy board into projects/default');
  }

  private async ensureDefaultProject(): Promise<void> {
    const list = await this.listProjects();
    if (list.length) return;
    await this.createProject({ key: DEFAULT_PROJECT_KEY, name: 'Default' });
  }

  private makeProject(key: string, name: string, description = '', members: string[] = []): Project {
    const now = NOW();
    return { key, name, description, members, createdAt: now, updatedAt: now };
  }

  // ------------------------------------------------------------ git helpers

  private async exists(p: string): Promise<boolean> {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  private async readJson<T>(p: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(p, 'utf8')) as T;
    } catch {
      return null;
    }
  }

  private async writeJson(p: string, obj: unknown): Promise<void> {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  }

  /** Commit only the workspace metadata + user registry (not any project's data). */
  private async commitMeta(message: string): Promise<void> {
    if (!this.autoCommit) return;
    try {
      await this.git.run(['add', '-A', '--', 'workspace.json', 'users']);
      await this.git.commit(message);
    } catch (err) {
      console.warn(`[nexplan] workspace commit failed: ${(err as Error).message}`);
    }
  }

  /** Commit everything (used for one-time migrations). */
  private async commitAll(message: string): Promise<void> {
    if (!this.autoCommit) return;
    try {
      await this.git.addAll();
      await this.git.commit(message);
    } catch (err) {
      console.warn(`[nexplan] workspace commit failed: ${(err as Error).message}`);
    }
  }

  private async loadConfig(): Promise<WorkspaceConfig> {
    const cfg =
      (await this.readJson<WorkspaceConfig>(path.join(this.root, 'workspace.json'))) ?? {
        defaultProject: DEFAULT_PROJECT_KEY,
        projects: [],
        createdAt: NOW(),
        enforcePermissions: false,
      };
    this.orgLayout = cfg.schema === 2;
    this.defaultOrgKey = cfg.defaultOrg || DEFAULT_ORG_KEY;
    return cfg;
  }

  /** Public accessor for the workspace configuration. */
  async getConfig(): Promise<WorkspaceConfig> {
    return this.loadConfig();
  }

  private projectDir(key: string, org?: string): string {
    assertKeySync(key, 'project');
    return path.join(this.boardRoot(org), key);
  }

  /** Projects root for an org: orgs/<org>/projects in schema 2, legacy projects/ otherwise. */
  private boardRoot(org?: string): string {
    if (!this.orgLayout) return path.join(this.root, 'projects');
    const o = org || this.defaultOrgKey;
    assertKeySync(o, 'org');
    return path.join(this.root, 'orgs', o, 'projects');
  }

  private orgDir(key: string): string {
    assertKeySync(key, 'org');
    return path.join(this.root, 'orgs', key);
  }

  // ------------------------------------------------------------ projects

  async listProjects(org?: string): Promise<Project[]> {
    const cfg = await this.loadConfig();
    const keys = this.orgLayout
      ? (await this.readDir(this.boardRoot(org))).filter((k) => !k.startsWith('.'))
      : cfg.projects;
    const out: Project[] = [];
    for (const key of keys) {
      const p = await this.getProject(key, org);
      if (p) out.push(p);
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return out;
  }

  async getProject(key: string, org?: string): Promise<Project | null> {
    if (!KEY_RE.test(key)) return null;
    const p = await this.readJson<Project>(path.join(this.projectDir(key, org), 'project.json'));
    return p ?? null;
  }

  async createProject(input: { key: string; name?: string; description?: string; members?: string[]; org?: string }): Promise<Project> {
    const key = input.key.trim();
    const org = input.org;
    await this.assertUsableProjectKey(key);
    if (await this.getProject(key, org)) throw new Error(`project already exists: ${key}`);
    const project = this.makeProject(
      key,
      input.name?.trim() || key,
      input.description?.trim() ?? '',
      input.members ?? [],
    );
    await this.writeJson(path.join(this.projectDir(key, org), 'project.json'), project);
    // Initialise the project's board (creates its git refs + subdirs).
    await this.getStore(key, org).init();
    // Legacy layout keeps a workspace-level registry; schema 2 discovers dirs.
    const cfg = await this.loadConfig();
    if (!this.orgLayout) {
      if (!cfg.projects.includes(key)) cfg.projects.push(key);
      await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    }
    await this.commitMeta(`project: create ${key}`);
    return project;
  }

  /** A key must be usable as a directory name under `projects/`. */
  private async assertUsableProjectKey(key: string): Promise<void> {
    if (!key || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(key)) {
      throw new Error(`invalid project key: "${key}" (use [a-zA-Z0-9_-])`);
    }
    if (key === DEFAULT_PROJECT_KEY && (await this.rootHasBoard())) {
      throw new Error('project key "default" is reserved for the workspace root board');
    }
  }

  async updateProject(
    key: string,
    patch: { name?: string; description?: string; members?: string[] },
    org?: string,
  ): Promise<Project> {
    const existing = await this.getProject(key, org);
    if (!existing) throw new Error(`project not found: ${key}`);
    const updated: Project = {
      ...existing,
      name: patch.name?.trim() ?? existing.name,
      description: patch.description ?? existing.description,
      members: patch.members ?? existing.members,
      updatedAt: NOW(),
    };
    await this.writeJson(path.join(this.projectDir(key, org), 'project.json'), updated);
    await this.commitMeta(`project: update ${key}`);
    return updated;
  }

  /**
   * Change a project's key. The key doubles as the directory name, so this moves
   * `projects/<old>` to `projects/<new>` with all of its data — work items, bugs,
   * docs, test cases, runs, archive bundles, per-project test-policy overrides —
   * and lets git record it as a rename rather than a delete + add. The
   * default-project pointer follows along.
   */
  async renameProjectKey(oldKey: string, newKeyInput: string, org?: string): Promise<Project> {
    const newKey = newKeyInput.trim();
    const existing = await this.getProject(oldKey, org);
    if (!existing) throw new Error(`project not found: ${oldKey}`);
    if (newKey === oldKey) return existing;
    await this.assertUsableProjectKey(newKey);
    if (await this.getProject(newKey, org)) throw new Error(`project already exists: ${newKey}`);
    const from = this.projectDir(oldKey, org);
    const to = this.projectDir(newKey, org);
    if (await this.exists(to)) throw new Error(`cannot rename ${oldKey} → ${newKey}: ${to} already exists`);

    await fs.rename(from, to);
    const updated: Project = { ...existing, key: newKey, updatedAt: NOW() };
    await this.writeJson(path.join(to, 'project.json'), updated);

    const cfg = await this.loadConfig();
    if (!this.orgLayout) {
      cfg.projects = cfg.projects.map((k) => (k === oldKey ? newKey : k));
      if (!cfg.projects.includes(newKey)) cfg.projects.push(newKey);
      if (cfg.defaultProject === oldKey) cfg.defaultProject = newKey;
      await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    } else if ((await this.getOrg(org || this.defaultOrgKey))?.defaultProject === oldKey) {
      await this.writeJson(path.join(this.orgDir(org || this.defaultOrgKey), 'org.json'), {
        ...(await this.getOrg(org || this.defaultOrgKey))!,
        defaultProject: newKey,
        updatedAt: NOW(),
      });
    }

    // Drop the cached store: it is rooted at the old path.
    this.stores.delete(this.storeKey(oldKey, org));
    this.stores.delete(this.storeKey(newKey, org));
    await this.commitAll(`project: rename ${oldKey} → ${newKey}`);
    return updated;
  }

  /**
   * Rename the key and/or update the display fields in one call. Both are admin
   * operations; the order matters because the key change moves the directory.
   */
  async updateProjectFull(
    key: string,
    patch: { newKey?: string; name?: string; description?: string; members?: string[] },
    org?: string,
  ): Promise<Project> {
    let current = key;
    if (patch.newKey !== undefined && patch.newKey.trim() && patch.newKey.trim() !== key) {
      current = (await this.renameProjectKey(key, patch.newKey, org)).key;
    }
    return this.updateProject(current, patch, org);
  }

  async deleteProject(key: string, org?: string): Promise<void> {
    const o = org || this.defaultOrgKey;
    if (!this.orgLayout && key === DEFAULT_PROJECT_KEY) throw new Error('cannot delete the default project');
    const existing = await this.getProject(key, org);
    if (!existing) throw new Error(`project not found: ${key}`);
    if (this.orgLayout && (await this.getOrg(o))?.defaultProject === key) {
      throw new Error('cannot delete the default project of an organization');
    }
    this.stores.delete(this.storeKey(key, org));
    await fs.rm(this.projectDir(key, org), { recursive: true, force: true });
    const cfg = await this.loadConfig();
    if (!this.orgLayout) {
      cfg.projects = cfg.projects.filter((k) => k !== key);
      if (cfg.defaultProject === key) cfg.defaultProject = cfg.projects[0] ?? DEFAULT_PROJECT_KEY;
      await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    }
    await this.commitAll(`project: delete ${key}`);
  }

  async setDefaultProject(key: string, org?: string): Promise<void> {
    if (!(await this.getProject(key, org))) throw new Error(`project not found: ${key}`);
    if (this.orgLayout) {
      const o = org || this.defaultOrgKey;
      const meta = await this.getOrg(o);
      if (!meta) throw new Error(`org not found: ${o}`);
      await this.writeJson(path.join(this.orgDir(o), 'org.json'), { ...meta, defaultProject: key, updatedAt: NOW() });
    } else {
      const cfg = await this.loadConfig();
      cfg.defaultProject = key;
      await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    }
    await this.commitMeta(`workspace: default project → ${key}`);
  }

  async setEnforcePermissions(value: boolean): Promise<void> {
    if (value) await this.ensureAdminExists(); // never enable strict mode with no admin
    const cfg = await this.loadConfig();
    cfg.enforcePermissions = value;
    await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    await this.commitMeta(`workspace: enforcePermissions=${value}`);
  }

  async getDefaultProjectKey(org?: string): Promise<string> {
    const cfg = await this.loadConfig();
    if (this.orgLayout) {
      const meta = await this.getOrg(org || this.defaultOrgKey);
      const want = meta?.defaultProject;
      if (want && (await this.getProject(want, org))) return want;
      const list = await this.listProjects(org);
      return list[0]?.key ?? DEFAULT_PROJECT_KEY;
    }
    if (cfg.defaultProject && (await this.getProject(cfg.defaultProject))) return cfg.defaultProject;
    return DEFAULT_PROJECT_KEY;
  }

  // ------------------------------------------------------------ stores

  /** Resolve a project for use; falls back to the workspace default. */
  async resolveProject(requested?: string, org?: string): Promise<string> {
    if (requested) {
      if (!(await this.getProject(requested, org))) throw new Error(`project not found: ${requested}`);
      return requested;
    }
    return this.getDefaultProjectKey(org);
  }

  private storeKey(key: string, org?: string): string {
    return this.orgLayout ? `${org || this.defaultOrgKey}/${key}` : key;
  }

  getStore(key: string, org?: string): Store {
    const ck = this.storeKey(key, org);
    let store = this.stores.get(ck);
    if (!store) {
      store = new Store({
        root: this.projectDir(key, org),
        agentName: this.agentName,
        autoCommit: this.autoCommit,
        // Injected so the store can gate archiving without knowing about
        // workspace.json or per-project overrides.
        testPolicy: () => this.getTestPolicy(key, org),
      });
      this.stores.set(ck, store);
    }
    return store;
  }

  async summary(projectKey?: string, org?: string): Promise<ProjectSummary> {
    const key = await this.resolveProject(projectKey, org);
    const base = await this.getStore(key, org).boardSummary();
    return { ...base, projectKey: key };
  }

  // ------------------------------------------------------------ organizations

  /** Org metadata; schema 1 exposes a synthetic single `default` org. */
  async getOrg(key: string): Promise<OrgMeta | null> {
    const cfg = await this.loadConfig();
    if (!this.orgLayout) {
      if (key !== DEFAULT_ORG_KEY) return null;
      return {
        key: DEFAULT_ORG_KEY,
        name: 'Default',
        status: 'active',
        createdAt: cfg.createdAt,
        updatedAt: cfg.createdAt,
        defaultProject: cfg.defaultProject || DEFAULT_PROJECT_KEY,
      };
    }
    return (await this.readJson<OrgMeta>(path.join(this.orgDir(key), 'org.json'))) ?? null;
  }

  async listOrgKeys(): Promise<string[]> {
    const cfg = await this.loadConfig();
    if (!this.orgLayout) return [DEFAULT_ORG_KEY];
    return cfg.orgs ?? (await this.readDir(path.join(this.root, 'orgs'))).filter((k) => !k.startsWith('.'));
  }

  /** Orgs the actor belongs to, with their role (never leaks other tenants). */
  async listOrgsFor(actor?: string): Promise<Array<OrgMeta & { role: UserRole }>> {
    const out: Array<OrgMeta & { role: UserRole }> = [];
    for (const key of await this.listOrgKeys()) {
      const meta = await this.getOrg(key);
      if (!meta || meta.status === 'deleted') continue;
      const m = actor ? (await this.getMembers(key))[actor] : undefined;
      if (m) out.push({ ...meta, role: m.role });
    }
    return out;
  }

  /** Platform-admin view of every org (management plane only). */
  async listAllOrgs(): Promise<OrgMeta[]> {
    const out: OrgMeta[] = [];
    for (const key of await this.listOrgKeys()) {
      const meta = await this.getOrg(key);
      if (meta) out.push(meta);
    }
    return out;
  }

  async getMembers(org: string): Promise<Record<string, OrgMember>> {
    return (await this.readJson<Record<string, OrgMember>>(path.join(this.orgDir(org), 'members.json'))) ?? {};
  }

  async assertOrgMember(org: string, author?: string, opts: { write?: boolean; manage?: boolean } = {}): Promise<void> {
    const cfg = await this.loadConfig();
    const meta = await this.getOrg(org);
    // Same message for "missing" and "not a member": never leak tenant existence.
    const deny = (reason: string) => {
      void this.auditPlatform('org.deny', { actor: author, org, detail: reason });
      throw new Error(`org not found: ${org}`);
    };
    if (!meta || meta.status === 'deleted') deny('missing-or-deleted');
    const members = await this.getMembers(org);
    const m = author ? members[author] : undefined;
    // The migrated default org keeps the legacy open-board semantics when
    // permissions are not enforced; every other org always requires membership.
    const openDefault = !cfg.enforcePermissions && org === (cfg.defaultOrg || DEFAULT_ORG_KEY);
    if (!m && !openDefault) deny('not-a-member');
    const role = m?.role ?? 'member';
    if (meta!.status === 'suspended') {
      if (opts.write) throw new Error(`org ${org} is suspended (read-only for org admins)`);
      if (role !== 'admin') deny('suspended-member-read');
    }
    if (opts.manage && role !== 'admin') throw new Error(`org admin role required for ${org}`);
  }

  async assertOrgAdmin(org: string, author?: string): Promise<void> {
    await this.assertOrgMember(org, author, { manage: true });
  }

  private async assertUsableOrgKey(key: string): Promise<void> {
    if (!key || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(key)) {
      throw new Error(`invalid org key: "${key}" (use [a-zA-Z0-9_-])`);
    }
  }

  async createOrg(input: { key: string; name?: string }, actor?: string): Promise<OrgMeta> {
    if (!(await this.isSuper(actor))) throw new Error('platform admin required to create an organization');
    const key = input.key.trim();
    await this.assertUsableOrgKey(key);
    if (key === DEFAULT_ORG_KEY) throw new Error('org key "default" is reserved for the migrated organization');
    if (await this.getOrg(key)) throw new Error(`org already exists: ${key}`);
    const now = NOW();
    const meta: OrgMeta = {
      key,
      name: input.name?.trim() || key,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      defaultProject: DEFAULT_PROJECT_KEY,
    };
    await this.writeJson(path.join(this.orgDir(key), 'org.json'), meta);
    await this.writeJson(path.join(this.orgDir(key), 'members.json'), {
      [actor as string]: { role: 'admin', joinedAt: now },
    });
    await fs.mkdir(path.join(this.orgDir(key), 'projects'), { recursive: true });
    const cfg = await this.loadConfig();
    cfg.schema = 2;
    cfg.defaultOrg = cfg.defaultOrg || DEFAULT_ORG_KEY;
    cfg.orgs = [...(cfg.orgs ?? []), key];
    await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    await this.loadConfig();
    await this.createProject({ key: DEFAULT_PROJECT_KEY, name: 'Default', org: key });
    await this.commitMeta(`org: create ${key}`);
    await this.auditPlatform('org.create', { actor, org: key });
    return meta;
  }

  /** Display-name (and settings) update; caller enforces org admin / super. */
  async updateOrgMeta(meta: OrgMeta, actor?: string): Promise<OrgMeta> {
    const existing = await this.getOrg(meta.key);
    if (!existing) throw new Error(`org not found: ${meta.key}`);
    const updated = { ...existing, ...meta, key: existing.key, updatedAt: NOW() };
    await this.writeJson(path.join(this.orgDir(existing.key), 'org.json'), updated);
    await this.commitMeta(`org: update ${existing.key}`);
    await this.auditOrg(existing.key, 'org.update', { actor, detail: meta.name !== existing.name ? `name → ${meta.name}` : 'settings' });
    return updated;
  }

  async setOrgStatus(key: string, status: OrgStatus, actor?: string): Promise<OrgMeta> {
    if (!(await this.isSuper(actor))) throw new Error('platform admin required to change org status');
    const meta = await this.getOrg(key);
    if (!meta) throw new Error(`org not found: ${key}`);
    const updated = { ...meta, status, updatedAt: NOW() };
    await this.writeJson(path.join(this.orgDir(key), 'org.json'), updated);
    await this.commitMeta(`org: ${key} status → ${status}`);
    await this.auditPlatform('org.status', { actor, org: key, detail: status });
    return updated;
  }

  async renameOrg(oldKey: string, newKeyInput: string, actor?: string): Promise<OrgMeta> {
    if (!(await this.isSuper(actor))) throw new Error('platform admin required to rename an organization');
    const newKey = newKeyInput.trim();
    const meta = await this.getOrg(oldKey);
    if (!meta) throw new Error(`org not found: ${oldKey}`);
    if (newKey === oldKey) return meta;
    await this.assertUsableOrgKey(newKey);
    if (newKey === DEFAULT_ORG_KEY) throw new Error('org key "default" is reserved');
    if (await this.getOrg(newKey)) throw new Error(`org already exists: ${newKey}`);
    await fs.rename(this.orgDir(oldKey), this.orgDir(newKey));
    const updated = { ...meta, key: newKey, updatedAt: NOW() };
    await this.writeJson(path.join(this.orgDir(newKey), 'org.json'), updated);
    const cfg = await this.loadConfig();
    cfg.orgs = (cfg.orgs ?? []).map((k) => (k === oldKey ? newKey : k));
    if (cfg.defaultOrg === oldKey) cfg.defaultOrg = newKey;
    await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    for (const ck of [...this.stores.keys()]) if (ck.startsWith(`${oldKey}/`)) this.stores.delete(ck);
    await this.loadConfig();
    await this.commitAll(`org: rename ${oldKey} → ${newKey}`);
    await this.auditPlatform('org.rename', { actor, org: newKey, detail: oldKey });
    return updated;
  }

  async setMember(org: string, userId: string, role: UserRole, actor?: string): Promise<OrgMember> {
    await this.assertOrgAdmin(org, actor);
    if (!(await this.getUser(userId))) throw new Error(`user not found: ${userId} (register the account first)`);
    const members = await this.getMembers(org);
    const existed = Boolean(members[userId]);
    const entry: OrgMember = { role, joinedAt: members[userId]?.joinedAt ?? NOW() };
    members[userId] = entry;
    await this.writeJson(path.join(this.orgDir(org), 'members.json'), members);
    await this.commitMeta(`org: ${org} member ${userId} → ${role}`);
    await this.auditOrg(org, existed ? 'member.role' : 'member.add', { actor, target: userId, detail: role });
    return entry;
  }

  /** Invite an existing account, or (F12) create one that only joins this org. */
  async inviteMember(
    org: string,
    input: { id: string; role?: UserRole; name?: string; createAccount?: boolean; password?: string },
    actor?: string,
  ): Promise<OrgMember> {
    await this.assertOrgAdmin(org, actor);
    const id = input.id.trim();
    if (!id) throw new Error('user id required');
    if (!(await this.getUser(id))) {
      if (!input.createAccount) throw new Error(`user not found: ${id} (register the account first, or pass createAccount)`);
      if (!input.password) throw new Error('password required when creating an account via invite');
      await this.createUser({
        id,
        name: input.name,
        role: 'member',
        password: input.password,
        skipDefaultOrg: true,
        mustChangePassword: true,
      });
      await this.auditOrg(org, 'member.invite-create', { actor, target: id });
    }
    return this.setMember(org, id, this.validRole(input.role) ?? 'member', actor);
  }

  async removeMember(org: string, userId: string, actor?: string): Promise<void> {
    await this.assertOrgAdmin(org, actor);
    const members = await this.getMembers(org);
    if (!members[userId]) throw new Error(`not a member of ${org}: ${userId}`);
    const admins = Object.entries(members).filter(([, m]) => m.role === 'admin');
    if (members[userId].role === 'admin' && admins.length <= 1) {
      throw new Error('cannot remove the last org admin');
    }
    delete members[userId];
    await this.writeJson(path.join(this.orgDir(org), 'members.json'), members);
    await this.commitMeta(`org: ${org} member removed ${userId}`);
    await this.auditOrg(org, 'member.remove', { actor, target: userId });
  }

  // ------------------------------------------------------------ audit (R6)

  private async appendAudit(file: string, ev: AuditEvent): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Rotation: keep the live file bounded; the previous generation stays for export.
    try {
      const raw = await fs.readFile(file, 'utf8');
      if (raw.split('\n').filter(Boolean).length > 5000) {
        await fs.rename(file, file.replace(/\.jsonl$/, '.1.jsonl'));
      }
    } catch { /* first write */ }
    await fs.appendFile(file, JSON.stringify(ev) + '\n', 'utf8');
  }

  async auditPlatform(action: string, opts: { actor?: string; org?: string; target?: string; detail?: string } = {}): Promise<void> {
    await this.appendAudit(path.join(this.root, 'audit.jsonl'), { at: NOW(), action, ...opts });
  }

  async auditOrg(org: string, action: string, opts: { actor?: string; target?: string; detail?: string } = {}): Promise<void> {
    await this.appendAudit(path.join(this.orgDir(org), 'audit.jsonl'), { at: NOW(), action, org, ...opts });
  }

  private async readAudit(file: string, limit: number): Promise<AuditEvent[]> {
    let raw = '';
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      return [];
    }
    return raw
      .split('\n')
      .filter(Boolean)
      .slice(-limit)
      .map((l) => JSON.parse(l) as AuditEvent)
      .reverse();
  }

  async listPlatformAudit(limit = 200): Promise<AuditEvent[]> {
    return this.readAudit(path.join(this.root, 'audit.jsonl'), limit);
  }

  async listOrgAudit(org: string, limit = 200): Promise<AuditEvent[]> {
    return this.readAudit(path.join(this.orgDir(org), 'audit.jsonl'), limit);
  }

// ------------------------------------------------------------ P2: transfer / shares / usage / export

  private async hashFiles(dir: string, rels: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const rel of rels) out[rel] = createHash('sha256').update(await fs.readFile(path.join(dir, rel))).digest('hex');
    return out;
  }

  private async dirBytes(dir: string): Promise<number> {
    let total = 0;
    for (const rel of await this.walkFiles(dir)) {
      if (rel.split(path.sep).includes('.git')) continue;
      total += (await fs.stat(path.join(dir, rel))).size;
    }
    return total;
  }

  /** Rewrite three-segment nexplan:// links of one project after a cross-org move. */
  private async rewriteOrgLinks(dir: string, fromOrg: string, toOrg: string, key: string): Promise<number> {
    const needle = `nexplan://${fromOrg}/${key}/doc/`;
    const repl = `nexplan://${toOrg}/${key}/doc/`;
    let n = 0;
    for (const rel of await this.walkFiles(dir)) {
      if (!/\.(json|md)$/i.test(rel)) continue;
      const p = path.join(dir, rel);
      const raw = await fs.readFile(p, 'utf8');
      if (!raw.includes(needle)) continue;
      const hits = raw.split(needle).length - 1;
      await fs.writeFile(p, raw.split(needle).join(repl), 'utf8');
      n += hits;
    }
    return n;
  }

  /** F13: move a project between orgs (super, management plane), zero-loss verified. */
  async transferProject(
    fromOrg: string,
    key: string,
    toOrg: string,
    actor?: string,
  ): Promise<{ project: string; from: string; to: string; membersAdded: string[]; linksRewritten: number }> {
    if (!(await this.isSuper(actor))) throw new Error('platform admin required to transfer a project');
    const src = await this.getOrg(fromOrg);
    const dst = await this.getOrg(toOrg);
    if (!src || !dst) throw new Error(`org not found: ${!src ? fromOrg : toOrg}`);
    if (src.status !== 'active' || dst.status !== 'active') throw new Error('org suspended or deleted: transfer refused');
    if (fromOrg === toOrg) throw new Error('source and target org are the same');
    const project = await this.getProject(key, fromOrg);
    if (!project) throw new Error(`project not found: ${key}`);
    if (await this.getProject(key, toOrg)) throw new Error(`project already exists in target org: ${key}`);
    const srcDir = this.projectDir(key, fromOrg);
    const dstDir = this.projectDir(key, toOrg);
    const before = await this.walkFiles(srcDir);
    const beforeHash = await this.hashFiles(srcDir, before);
    await fs.rename(srcDir, dstDir);
    const after = await this.walkFiles(dstDir);
    const afterHash = await this.hashFiles(dstDir, after);
    if (JSON.stringify(before) !== JSON.stringify(after) || JSON.stringify(beforeHash) !== JSON.stringify(afterHash)) {
      await fs.rename(dstDir, srcDir);
      throw new Error('transfer verification failed; rolled back');
    }
    for (const ck of [...this.stores.keys()]) {
      if (ck === `${fromOrg}/${key}` || ck === `${toOrg}/${key}`) this.stores.delete(ck);
    }
    // Member rewrite: project roster gains target-org membership where missing.
    const membersAdded: string[] = [];
    const dstMembers = await this.getMembers(toOrg);
    for (const uid of project.members ?? []) {
      if (!dstMembers[uid] && (await this.getUser(uid))) {
        dstMembers[uid] = { role: 'member', joinedAt: NOW() };
        membersAdded.push(uid);
      }
    }
    if (membersAdded.length) await this.writeJson(path.join(this.orgDir(toOrg), 'members.json'), dstMembers);
    const linksRewritten = await this.rewriteOrgLinks(dstDir, fromOrg, toOrg, key);
    await this.commitAll(`org: transfer project ${key} ${fromOrg} → ${toOrg}`);
    await this.auditPlatform('org.transfer', { actor, org: toOrg, target: key, detail: `${fromOrg} → ${toOrg}` });
    return { project: key, from: fromOrg, to: toOrg, membersAdded, linksRewritten };
  }

  async getShares(org: string): Promise<Record<string, DocShare>> {
    return (await this.readJson<Record<string, DocShare>>(path.join(this.orgDir(org), 'shares.json'))) ?? {};
  }

  /** F14: explicit read-only cross-org doc share with expiry (org admin). */
  async createShare(org: string, project: string, slug: string, ttlHours: number, actor?: string): Promise<DocShare> {
    await this.assertOrgAdmin(org, actor);
    const meta = await this.getOrg(org);
    if (!meta || meta.status !== 'active') throw new Error(`org not found: ${org}`);
    const doc = await this.getStore(project, org).getDoc(slug);
    if (!doc) throw new Error(`doc not found: ${slug}`);
    const hours = Math.min(Math.max(Number(ttlHours) || 24, 1), 24 * 30);
    const share: DocShare = {
      token: randomBytes(12).toString('hex'),
      project,
      slug,
      createdAt: NOW(),
      expiresAt: new Date(Date.now() + hours * 3600_000).toISOString(),
      createdBy: actor,
    };
    const shares = await this.getShares(org);
    shares[share.token] = share;
    await this.writeJson(path.join(this.orgDir(org), 'shares.json'), shares);
    await this.commitMeta(`org: ${org} share ${project}/${slug}`);
    await this.auditOrg(org, 'share.create', { actor, target: `${project}/${slug}`, detail: share.expiresAt });
    return share;
  }

  async listShares(org: string): Promise<DocShare[]> {
    return Object.values(await this.getShares(org)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async revokeShare(org: string, token: string, actor?: string): Promise<void> {
    await this.assertOrgAdmin(org, actor);
    const shares = await this.getShares(org);
    if (!shares[token]) throw new Error(`share not found: ${token}`);
    shares[token] = { ...shares[token], revokedAt: NOW() };
    await this.writeJson(path.join(this.orgDir(org), 'shares.json'), shares);
    await this.commitMeta(`org: ${org} share revoked`);
    await this.auditOrg(org, 'share.revoke', { actor, target: token });
  }

  /** Resolve a public share token; null when missing/revoked/expired/org inactive. */
  async resolveShare(token: string): Promise<{ org: string; share: DocShare } | null> {
    for (const org of await this.listOrgKeys()) {
      const share = (await this.getShares(org))[token];
      if (!share) continue;
      const meta = await this.getOrg(org);
      if (!meta || meta.status !== 'active') return null;
      if (share.revokedAt || new Date(share.expiresAt).getTime() < Date.now()) return null;
      return { org, share };
    }
    return null;
  }

  /** F15: per-org usage report (counts + members + bytes + shares). */
  async orgUsage(org: string): Promise<{
    org: string;
    members: number;
    shares: number;
    bytes: number;
    projects: Array<{ key: string; summary: ProjectSummary }>;
  }> {
    const meta = await this.getOrg(org);
    if (!meta) throw new Error(`org not found: ${org}`);
    const projects = [];
    for (const p of await this.listProjects(org)) projects.push({ key: p.key, summary: await this.summary(p.key, org) });
    return {
      org,
      members: Object.keys(await this.getMembers(org)).length,
      shares: Object.keys(await this.getShares(org)).length,
      bytes: await this.dirBytes(this.orgDir(org)),
      projects,
    };
  }

  /** F16/D6: physical cleanup of soft-deleted orgs past the retention window. */
  async purgeDeletedOrgs(candidates: string[], days = 30): Promise<{ purged: string[]; backupDir: string }> {
    const cutoff = Date.now() - days * 86400_000;
    const eligible: string[] = [];
    for (const key of candidates) {
      const meta = await this.getOrg(key);
      if (meta?.status === 'deleted' && new Date(meta.updatedAt).getTime() <= cutoff) eligible.push(key);
    }
    if (!eligible.length) return { purged: [], backupDir: '' };
    const backupDir = path.join(this.root, `.purge-backup-${Date.now()}`);
    await fs.mkdir(backupDir, { recursive: true });
    for (const key of eligible) {
      const src = this.orgDir(key);
      const dst = path.join(backupDir, key);
      await fs.cp(src, dst, { recursive: true });
      const a = await this.walkFiles(src);
      const b = await this.walkFiles(dst);
      if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`purge backup incomplete: ${key}`);
      const ha = await this.hashFiles(src, a);
      const hb = await this.hashFiles(dst, b);
      if (JSON.stringify(ha) !== JSON.stringify(hb)) throw new Error(`purge backup mismatch: ${key}`);
    }
    for (const key of eligible) {
      await fs.rm(this.orgDir(key), { recursive: true, force: true });
      for (const ck of [...this.stores.keys()]) if (ck.startsWith(`${key}/`)) this.stores.delete(ck);
    }
    const cfg = await this.loadConfig();
    cfg.orgs = (cfg.orgs ?? []).filter((k) => !eligible.includes(k));
    await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
    await this.loadConfig();
    await this.commitAll(`org: purge deleted ${eligible.join(', ')}`);
    for (const key of eligible) await this.auditPlatform('org.purge', { org: key, detail: `${days}d retention` });
    return { purged: eligible, backupDir };
  }

  /** F16: export is allowed for super or the org's own admin, even suspended/deleted. */
  async assertOrgExport(org: string, actor?: string): Promise<string> {
    const meta = await this.getOrg(org);
    if (!meta) throw new Error(`org not found: ${org}`);
    if (await this.isSuper(actor)) return this.orgDir(org);
    const m = (await this.getMembers(org))[actor ?? ''];
    if (!m || m.role !== 'admin') throw new Error(`org not found: ${org}`);
    return this.orgDir(org);
  }

  // ------------------------------------------------------------ migration (zero-loss)

  /** Per-project entity counts + counters + user credential hashes, layout-aware. */
  private async snapshotLayout(projectsRoot?: string): Promise<Record<string, unknown>> {
    const root = projectsRoot ?? this.boardRoot();
    const snap: Record<string, unknown> = {};
    const projects: Record<string, unknown> = {};
    for (const key of (await this.readDir(root)).filter((k) => !k.startsWith('.'))) {
      const entry: Record<string, unknown> = {};
      for (const d of ['workitems', 'bugs', 'docs', 'testcases', 'testruns', 'plans', 'archive']) {
        entry[d] = (await this.readDir(path.join(root, key, d))).filter((x) => !x.startsWith('.')).sort();
      }
      entry.counters = await this.readJson(path.join(root, key, '.counters.json'));
      projects[key] = entry;
    }
    snap.projects = projects;
    snap.users = (await this.listUsers()).map((u) => [u.id, u.passwordHash ?? null]).sort();
    return snap;
  }

  private async walkFiles(dir: string, base = dir): Promise<string[]> {
    const out: string[] = [];
    for (const name of await this.readDir(dir)) {
      const p = path.join(dir, name);
      const st = await fs.stat(p);
      if (st.isDirectory()) out.push(...(await this.walkFiles(p, base)));
      else out.push(path.relative(base, p));
    }
    return out.sort();
  }

  /** Copy projects/users/workspace.json into a backup dir and verify byte-equality. */
  private async backupForMigration(backupDir: string): Promise<void> {
    await fs.mkdir(backupDir, { recursive: true });
    for (const name of ['projects', 'users', 'workspace.json']) {
      const src = path.join(this.root, name);
      if (!(await this.exists(src))) continue;
      await fs.cp(src, path.join(backupDir, name), { recursive: true });
    }
    for (const name of ['projects', 'users', 'workspace.json']) {
      const src = path.join(this.root, name);
      if (!(await this.exists(src))) continue;
      const dst = path.join(backupDir, name);
      const a = await this.walkFiles(src);
      const b = await this.walkFiles(dst);
      if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`migration backup incomplete: ${name}`);
      for (const rel of a) {
        const [x, y] = await Promise.all([fs.readFile(path.join(src, rel)), fs.readFile(path.join(dst, rel))]);
        if (!x.equals(y)) throw new Error(`migration backup mismatch: ${name}/${rel}`);
      }
    }
  }

  /**
   * One-time upgrade of a legacy single-board workspace into the multi-org
   * layout. Zero-loss guarantees: verified full backup first, atomic rename,
   * before/after snapshot comparison with automatic rollback on any mismatch,
   * idempotent re-runs (including resume after a crash between rename and
   * config upgrade), and a lockfile against concurrent migrations.
   */
  async migrateToOrgs(opts: { dryRun?: boolean } = {}): Promise<{ migrated: boolean; backupDir?: string; dryRun?: boolean }> {
    const cfg = await this.loadConfig();
    if (cfg.schema === 2) return { migrated: false };
    const legacyProjects = path.join(this.root, 'projects');
    const orgProjects = path.join(this.orgDir(DEFAULT_ORG_KEY), 'projects');
    const hasLegacy = await this.exists(legacyProjects);
    const partial = await this.exists(orgProjects);
    if (!hasLegacy && !partial) {
      // Nothing to move (fresh workspace): still adopt the org layout.
    }
    // Resume-safe: before-snapshot reads wherever the data currently lives.
    const before = await this.snapshotLayout(hasLegacy ? legacyProjects : orgProjects);
    if (opts.dryRun) return { migrated: false, dryRun: true };
    const lock = path.join(this.root, '.migrate.lock');
    if (await this.exists(lock)) throw new Error('migration already in progress (.migrate.lock present)');
    await fs.writeFile(lock, String(process.pid), 'utf8');
    try {
      const backupDir = path.join(this.root, `.migration-backup-${Date.now()}`);
      await this.backupForMigration(backupDir);
      await fs.mkdir(orgProjects, { recursive: true });
      if (hasLegacy) await fs.rename(legacyProjects, orgProjects);
      const members: Record<string, OrgMember> = {};
      for (const u of await this.listUsers()) {
        members[u.id] = { role: u.role, joinedAt: NOW() };
        if (u.role === 'admin' && u.platform !== 'super') {
          await this.writeUserFile({ ...u, platform: 'super' });
        }
      }
      await this.writeJson(path.join(this.orgDir(DEFAULT_ORG_KEY), 'members.json'), members);
      const now = NOW();
      await this.writeJson(path.join(this.orgDir(DEFAULT_ORG_KEY), 'org.json'), {
        key: DEFAULT_ORG_KEY,
        name: 'Default',
        status: 'active',
        createdAt: now,
        updatedAt: now,
        defaultProject: cfg.defaultProject || DEFAULT_PROJECT_KEY,
      } satisfies OrgMeta);
      await this.writeJson(path.join(this.root, 'workspace.json'), {
        ...cfg,
        schema: 2,
        defaultOrg: DEFAULT_ORG_KEY,
        orgs: [DEFAULT_ORG_KEY],
      });
      await this.loadConfig();
      const after = await this.snapshotLayout(orgProjects);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        if (await this.exists(orgProjects)) await fs.rename(orgProjects, legacyProjects);
        await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
        await this.loadConfig();
        throw new Error('migration verification failed (snapshot mismatch); rolled back to legacy layout');
      }
      await this.commitAll('workspace: migrate to multi-org layout');
      return { migrated: true, backupDir };
    } finally {
      await fs.rm(lock, { force: true });
    }
  }

  // ------------------------------------------------------------ users

  async listUsers(): Promise<User[]> {
    const files = (await this.readDir(path.join(this.root, 'users'))).filter((f) => f.endsWith('.json'));
    const out: User[] = [];
    for (const f of files) {
      const u = await this.readJson<User>(path.join(this.root, 'users', f));
      if (u) out.push(u);
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  async getUser(id: string): Promise<User | null> {
    return (await this.readJson<User>(path.join(this.root, 'users', `${id}.json`))) ?? null;
  }

  async createUser(input: { id: string; name?: string; kind?: UserKind; role?: UserRole; password?: string; skipDefaultOrg?: boolean; mustChangePassword?: boolean }): Promise<User> {
    const id = input.id.trim();
    if (!id) throw new Error('user id required');
    if (await this.getUser(id)) throw new Error(`user already exists: ${id}`);
    const role = this.validRole(input.role) ?? 'member';
    const user: User = {
      id,
      name: input.name?.trim() || id,
      kind: input.kind ?? 'human',
      role,
      platform: role === 'admin' ? 'super' : null,
      createdAt: NOW(),
    };
    if (input.password) user.passwordHash = hashPassword(input.password);
    if (input.mustChangePassword) user.mustChangePassword = true;
    await this.writeUserFile(user);
    // Legacy semantics: a registered account could use the (default) board.
    // Keep that for the migrated default org; other orgs require an invite.
    if (this.orgLayout && !input.skipDefaultOrg) {
      const members = await this.getMembers(this.defaultOrgKey);
      if (!members[id]) {
        members[id] = { role: user.role, joinedAt: NOW() };
        await this.writeJson(path.join(this.orgDir(this.defaultOrgKey), 'members.json'), members);
      }
    }
    await this.commitMeta(`user: create ${id}`);
    return user;
  }

  /**
   * Guarantee the workspace always has at least one `admin` so that strict mode
   * (`enforcePermissions`) can never lock everyone out of management. Called on
   * init and whenever strict mode is enabled; only writes when it is actually
   * missing (and the default id is not already taken by a non-admin).
   */
  private async ensureAdminExists(): Promise<void> {
    const users = await this.listUsers();
    if (users.some((u) => u.role === 'admin')) return; // an admin already exists
    if (await this.getUser(DEFAULT_ADMIN_ID)) return; // id taken by a non-admin; leave it alone
    await this.writeUserFile({
      id: DEFAULT_ADMIN_ID,
      name: DEFAULT_ADMIN_ID,
      kind: 'human',
      role: 'admin',
      platform: 'super',
      createdAt: NOW(),
      passwordHash: hashPassword(DEFAULT_ADMIN_PASSWORD),
      mustChangePassword: true,
    });
  }

  private async writeUserFile(user: User): Promise<void> {
    await this.writeJson(path.join(this.root, 'users', `${user.id}.json`), user);
  }

  async updateUser(id: string, patch: { name?: string; kind?: UserKind; role?: UserRole; password?: string }): Promise<User> {
    const existing = await this.getUser(id);
    if (!existing) throw new Error(`user not found: ${id}`);
    const role = this.validRole(patch.role) ?? existing.role;
    const updated: User = {
      ...existing,
      name: patch.name?.trim() ?? existing.name,
      kind: patch.kind ?? existing.kind,
      role,
      platform: role === 'admin' ? 'super' : null,
    };
    if (patch.password) {
      updated.passwordHash = hashPassword(patch.password);
      updated.mustChangePassword = false;
    }
    await this.writeUserFile(updated);
    if (this.orgLayout && patch.role !== undefined) {
      const members = await this.getMembers(this.defaultOrgKey);
      if (members[id]) {
        members[id] = { ...members[id], role: updated.role };
        await this.writeJson(path.join(this.orgDir(this.defaultOrgKey), 'members.json'), members);
      }
    }
    await this.commitMeta(`user: update ${id}`);
    return updated;
  }

  /** Set (or reset) a user's password. Clears the must-change-on-login flag. */
  async setUserPassword(id: string, password: string): Promise<void> {
    const existing = await this.getUser(id);
    if (!existing) throw new Error(`user not found: ${id}`);
    if (!password) throw new Error('password required');
    await this.writeUserFile({ ...existing, passwordHash: hashPassword(password), mustChangePassword: false });
    await this.commitMeta(`user: set password ${id}`);
  }

  /** Verify a password for a user id. Unknown users and users without a hash fail. */
  async verifyUserPassword(id: string, password: string): Promise<boolean> {
    const user = await this.getUser(id);
    if (!user?.passwordHash) return false;
    return verifyPassword(password, user.passwordHash);
  }

  async deleteUser(id: string): Promise<void> {
    if (!(await this.getUser(id))) throw new Error(`user not found: ${id}`);
    await fs.rm(path.join(this.root, 'users', `${id}.json`), { force: true });
    if (this.orgLayout) {
      for (const org of await this.listOrgKeys()) {
        const members = await this.getMembers(org);
        if (members[id]) {
          delete members[id];
          await this.writeJson(path.join(this.orgDir(org), 'members.json'), members);
        }
      }
    }
    await this.commitMeta(`user: delete ${id}`);
  }

  /** Resolve the effective role for an author. Unknown authors default to member. */
  async roleOf(author?: string, org?: string): Promise<UserRole> {
    if (!author) return 'member';
    if (this.orgLayout) {
      const m = (await this.getMembers(org || this.defaultOrgKey))[author];
      return m?.role ?? 'member';
    }
    const user = await this.getUser(author);
    return user?.role ?? 'member';
  }

  /** Enforce write permission. A known `viewer` is read-only; everything else is allowed. */
  async assertCanWrite(author?: string, org?: string): Promise<void> {
    if (this.orgLayout) {
      const o = org || this.defaultOrgKey;
      const cfg = await this.loadConfig();
      // Legacy message for unregistered accounts on the open default board.
      if (cfg.enforcePermissions && o === this.defaultOrgKey && author && !(await this.getUser(author))) {
        throw new Error(`user not registered: ${author} (register with nexplan user add)`);
      }
      await this.assertOrgMember(o, author, { write: true });
    }
    const cfg = await this.loadConfig();
    if (!cfg.enforcePermissions) return;
    const user = author ? await this.getUser(author) : null;
    if (!user && (author || this.agentName)) {
      throw new Error(`user not registered: ${author || this.agentName} (register with nexplan user add)`);
    }
    if ((await this.roleOf(author, org)) === 'viewer') throw new Error(`user ${author} is read-only (viewer)`);
  }

  /** Workspace management (projects, users, config) requires the `admin` role in
   * strict mode. When permissions are off, management is open to everyone. */
  async assertAdmin(author?: string, org?: string): Promise<void> {
    const cfg = await this.loadConfig();
    if (org) {
      // Organization-scoped management: org admin (strict mode only, like before).
      if (!cfg.enforcePermissions) return;
      await this.assertOrgAdmin(org, author);
      return;
    }
    if (!cfg.enforcePermissions) return;
    if (!(await this.isSuper(author))) {
      throw new Error(`platform admin role required to manage the workspace (current: ${await this.roleOf(author)})`);
    }
  }

  /** Platform admin marker (schema 1 falls back to the legacy global admin role). */
  async isSuper(author?: string): Promise<boolean> {
    if (!author) return false;
    const user = await this.getUser(author);
    if (!user) return false;
    if (user.platform === 'super') return true;
    return !this.orgLayout && user.role === 'admin';
  }

  /**
   * Project-level access control.
   *
   * - Roster gate (always active): a project that lists members restricts access
   *   to those members plus admins. Projects with an empty roster stay open.
   * - Strict gate (when `enforcePermissions`): the author must be a registered user
   *   who is an admin or a project member.
   * - Write gate (always active): `viewer` is read-only.
   */
  async assertProjectAccess(projectKey: string, author?: string, opts: { write?: boolean; org?: string } = {}): Promise<void> {
    const cfg = await this.loadConfig();
    if (this.orgLayout) await this.assertOrgMember(opts.org || this.defaultOrgKey, author, { write: opts.write });
    const role = await this.roleOf(author, opts.org);
    const project = await this.getProject(projectKey, opts.org);
    const members = project?.members ?? [];
    const isAdmin = role === 'admin';
    const isMember = author ? members.includes(author) : false;

    if (members.length > 0 && !isAdmin && !isMember) {
      throw new Error(`no access to project "${projectKey}": "${author || '?'}" is not a project member`);
    }
    if (cfg.enforcePermissions) {
      if (!author) {
        throw new Error('no author supplied for an enforced-permissions workspace');
      }
      const user = await this.getUser(author);
      if (!user) {
        throw new Error(`user not registered: ${author} (register with nexplan user add)`);
      }
      if (!isAdmin && !isMember) {
        throw new Error(`no access to project "${projectKey}": "${author}" is not a member`);
      }
    }
    if (opts.write && role === 'viewer') {
      throw new Error(`user ${author} is read-only (viewer)`);
    }
  }

  /**
   * Deleting a record is a destructive action restricted to its creator or a
   * workspace admin. Unlike the looser write gate, this rule is enforced
   * regardless of `enforcePermissions`: a member can edit, but only the creator
   * (or an admin) can remove the record.
   */
  async assertCanDeleteRecord(projectKey: string, author: string | undefined, createdBy: string, org?: string): Promise<void> {
    const role = await this.roleOf(author, org);
    if (role === 'admin') return;
    if (author && author === createdBy) return;
    throw new Error(`only the creator (${createdBy}) or an admin can delete this item (current: ${author || '?'})`);
  }

  /** @deprecated kept as an alias of `assertCanDeleteRecord`. */
  async assertCanDeleteWorkItem(projectKey: string, author: string | undefined, createdBy: string): Promise<void> {
    return this.assertCanDeleteRecord(projectKey, author, createdBy);
  }

  /**
   * Delete a work item after applying the full access gate (project roster /
   * strict mode / viewer-read-only) plus the creator-or-admin rule.
   */
  async deleteWorkItem(projectKey: string, id: string, author?: string, org?: string): Promise<WorkItem> {
    await this.assertProjectAccess(projectKey, author, { write: true, org });
    const store = this.getStore(projectKey, org);
    const item = await store.getWorkItem(id);
    if (!item) throw new Error(`work item not found: ${id}`);
    await this.assertCanDeleteRecord(projectKey, author, item.createdBy, org);
    return store.deleteWorkItem(id);
  }

  /** Delete a test case (creator-or-admin), cascading its runs only with `force`. */
  async deleteTestCase(
    projectKey: string,
    id: string,
    author?: string,
    opts: { force?: boolean; org?: string } = {},
  ): Promise<{ deleted: TestCase; deletedRuns: number }> {
    await this.assertProjectAccess(projectKey, author, { write: true, org: opts.org });
    const store = this.getStore(projectKey, opts.org);
    const testCase = await store.getTestCase(id);
    if (!testCase) throw new Error(`test case not found: ${id}`);
    await this.assertCanDeleteRecord(projectKey, author, testCase.createdBy, opts.org);
    return store.deleteTestCase(id, opts);
  }

  // -------------------------------------------------------------- test policy

  /** Effective test policy for a project (project overrides workspace defaults). */
  async getTestPolicy(projectKey?: string, org?: string): Promise<TestPolicy> {
    const cfg = await this.loadConfig();
    const wsPolicy = cfg.testPolicy ?? {};
    const orgPolicy = this.orgLayout ? ((await this.getOrg(org || this.defaultOrgKey))?.settings?.testPolicy ?? {}) : {};
    const project = projectKey ? await this.getProject(projectKey, org) : null;
    const projPolicy = project?.testPolicy ?? {};
    return {
      requirePassingOnComplete:
        projPolicy.requirePassingOnComplete ??
        orgPolicy.requirePassingOnComplete ??
        wsPolicy.requirePassingOnComplete ??
        DEFAULT_TEST_POLICY.requirePassingOnComplete,
      allowForce:
        projPolicy.allowForce ?? orgPolicy.allowForce ?? wsPolicy.allowForce ?? DEFAULT_TEST_POLICY.allowForce,
      archive: {
        ...DEFAULT_ARCHIVE_POLICY,
        ...(wsPolicy.archive ?? {}),
        ...(orgPolicy.archive ?? {}),
        ...(projPolicy.archive ?? {}),
      },
    };
  }

  /**
   * Update the test policy. Workspace-wide by default; pass `project` to write a
   * project-level override.
   */
  async setTestPolicy(
    patch: TestPolicyOverride,
    opts: { project?: string; org?: string; actor?: string } = {},
  ): Promise<TestPolicy> {
    if (opts.project) {
      const project = await this.getProject(opts.project, opts.org);
      if (!project) throw new Error(`project not found: ${opts.project}`);
      const current = project.testPolicy ?? {};
      const merged = this.mergeTestPolicy(current, patch);
      await this.writeJson(path.join(this.projectDir(opts.project, opts.org), 'project.json'), {
        ...project,
        testPolicy: merged,
        updatedAt: NOW(),
      });
      await this.commitMeta(`project: test policy ${opts.project}`);
    } else if (opts.org) {
      await this.assertOrgAdmin(opts.org, opts.actor);
      const meta = await this.getOrg(opts.org);
      if (!meta) throw new Error(`org not found: ${opts.org}`);
      const merged = this.mergeTestPolicy(meta.settings?.testPolicy ?? {}, patch);
      await this.writeJson(path.join(this.orgDir(opts.org), 'org.json'), {
        ...meta,
        settings: { ...(meta.settings ?? {}), testPolicy: merged },
        updatedAt: NOW(),
      });
      await this.commitMeta(`org: test policy ${opts.org}`);
      await this.auditOrg(opts.org, 'settings.testPolicy', { actor: opts.actor, detail: JSON.stringify(patch) });
    } else {
      const cfg = await this.loadConfig();
      cfg.testPolicy = this.mergeTestPolicy(cfg.testPolicy ?? {}, patch);
      await this.writeJson(path.join(this.root, 'workspace.json'), cfg);
      await this.commitMeta('workspace: test policy');
    }
    return this.getTestPolicy(opts.project, opts.org);
  }

  private mergeTestPolicy(current: TestPolicyOverride, patch: TestPolicyOverride): TestPolicyOverride {
    const archive: Partial<ArchivePolicy> = { ...(current.archive ?? {}), ...(patch.archive ?? {}) };
    return {
      ...current,
      ...patch,
      archive: Object.keys(archive).length ? archive : undefined,
    };
  }

  /**
   * Complete a work item after applying the optional test gate. The gate is off
   * by default: without it the caller gets a verification summary (and a note
   * when tests are failing) but completion is never blocked.
   */
  async completeWorkItem(
    projectKey: string,
    id: string,
    opts: { note?: string; closeLinkedBugs?: boolean; force?: boolean; author?: string; org?: string } = {},
  ): Promise<{ item: WorkItem; closedBugs: import('./types.js').Bug[]; verification: WorkItemVerification }> {
    await this.assertProjectAccess(projectKey, opts.author, { write: true, org: opts.org });
    const store = this.getStore(projectKey, opts.org);
    const policy = await this.getTestPolicy(projectKey, opts.org);
    const verification = await store.verificationForWorkItem(id);
    const unmet = verification.fail + verification.notRun;

    if (policy.requirePassingOnComplete && unmet > 0) {
      if (!opts.force) {
        const detail = [
          verification.fail ? `${verification.fail} failing (${verification.failing.join(', ')})` : '',
          verification.notRun ? `${verification.notRun} not run (${verification.notRunCases.join(', ')})` : '',
        ]
          .filter(Boolean)
          .join(' and ');
        const hint = policy.allowForce ? ' — pass force to complete anyway' : '';
        throw new Error(`cannot complete ${id}: linked test cases are ${detail}${hint}`);
      }
      if (!policy.allowForce) {
        throw new Error(`cannot complete ${id}: force is disabled by the project test policy`);
      }
    }

    const forceNote =
      opts.force && unmet > 0
        ? `forced completion with ${verification.fail} failing / ${verification.notRun} not run test case(s)`
        : undefined;
    const note = [opts.note, forceNote].filter(Boolean).join(' — ') || undefined;
    return store.completeWorkItem(id, {
      note,
      closeLinkedBugs: opts.closeLinkedBugs,
      author: opts.author,
      force: opts.force,
    });
  }

  /** Per-project statistics for all projects (for admin dashboards). */
  async projectsStats(org?: string): Promise<Array<Project & { summary: ProjectSummary }>> {
    const projects = await this.listProjects(org);
    const out: Array<Project & { summary: ProjectSummary }> = [];
    for (const p of projects) {
      const summary = { ...(await this.getStore(p.key, org).boardSummary()), projectKey: p.key } as ProjectSummary;
      out.push({ ...p, summary });
    }
    return out;
  }

  private validRole(v?: string): UserRole | undefined {
    return v && DEFAULT_USER_ROLES.includes(v as UserRole) ? (v as UserRole) : undefined;
  }

  private async readDir(p: string): Promise<string[]> {
    try {
      return await fs.readdir(p);
    } catch {
      return [];
    }
  }

  private async rootHasBoard(): Promise<boolean> {
    for (const d of ['workitems', 'bugs', 'docs', 'testcases', 'testruns']) {
      if (await this.exists(path.join(this.root, d))) return true;
    }
    return false;
  }
}
