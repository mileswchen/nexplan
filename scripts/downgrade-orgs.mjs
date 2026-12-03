#!/usr/bin/env node
/**
 * Offline emergency downgrade: multi-org layout (schema 2) → legacy single
 * board (schema 1). Prefer restoring the verified pre-migration backup; fall
 * back to a reverse rename + role write-back when no backup exists.
 *
 * Usage: node scripts/downgrade-orgs.mjs [root] [--yes]
 *   root   workspace root (default: $NEXPLAN_BOARD or cwd)
 *   --yes  actually perform the downgrade (default: dry-run report)
 *
 * STOP the web/MCP services before running this. The board's git history keeps
 * every migration commit, so `git revert` remains an additional safety net.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const yes = args.includes('--yes');
const root = path.resolve(args.find((a) => !a.startsWith('--')) || process.env.NEXPLAN_BOARD || process.cwd());

const exists = async (p) => {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
};
const readJson = async (p) => JSON.parse(await fs.readFile(p, 'utf8'));
const writeJson = async (p, o) => fs.writeFile(p, JSON.stringify(o, null, 2) + '\n', 'utf8');

const cfgPath = path.join(root, 'workspace.json');
if (!(await exists(cfgPath))) {
  console.error(`no workspace.json under ${root}`);
  process.exit(1);
}
const cfg = await readJson(cfgPath);
if (cfg.schema !== 2) {
  console.log('already legacy layout (schema != 2); nothing to do');
  process.exit(0);
}

const backups = (await fs.readdir(root)).filter((n) => n.startsWith('.migration-backup-')).sort();
const backup = backups.length ? path.join(root, backups[backups.length - 1]) : null;
const defaultOrg = cfg.defaultOrg || 'default';
const orgProjects = path.join(root, 'orgs', defaultOrg, 'projects');

const plan = [];
if (backup && (await exists(path.join(backup, 'projects'))) && (await exists(path.join(backup, 'workspace.json')))) {
  plan.push(`restore verified backup ${path.basename(backup)} (projects/, users/, workspace.json)`);
  plan.push('remove orgs/ tree (data lives in the backup)');
} else if (await exists(orgProjects)) {
  plan.push(`reverse rename orgs/${defaultOrg}/projects → projects/`);
  plan.push('write workspace.json schema 1 from org metadata');
  plan.push('write user roles back from orgs/<org>/members.json (default org)');
} else {
  console.error('neither a usable backup nor orgs/<default>/projects found; refusing to guess');
  process.exit(1);
}
plan.push('remove .migrate.lock if present');

console.log(`downgrade plan for ${root}:`);
for (const step of plan) console.log(`  - ${step}`);
if (!yes) {
  console.log('dry-run only; re-run with --yes to execute (services must be stopped)');
  process.exit(0);
}

if (backup && (await exists(path.join(backup, 'projects')))) {
  // Backup-first restore: copy back, verify, then drop the org tree.
  for (const name of ['projects', 'users', 'workspace.json']) {
    const src = path.join(backup, name);
    if (!(await exists(src))) continue;
    const dst = path.join(root, name);
    await fs.rm(dst, { recursive: true, force: true });
    await fs.cp(src, dst, { recursive: true });
  }
  const restored = await readJson(cfgPath);
  if (restored.schema === 2) throw new Error('backup workspace.json is still schema 2; aborting');
  await fs.rm(path.join(root, 'orgs'), { recursive: true, force: true });
} else {
  const orgMeta = await readJson(path.join(root, 'orgs', defaultOrg, 'org.json'));
  const members = await readJson(path.join(root, 'orgs', defaultOrg, 'members.json')).catch(() => ({}));
  await fs.rename(orgProjects, path.join(root, 'projects'));
  const keys = (await fs.readdir(path.join(root, 'projects'))).filter((k) => !k.startsWith('.'));
  for (const [uid, m] of Object.entries(members)) {
    const up = path.join(root, 'users', `${uid}.json`);
    if (!(await exists(up))) continue;
    const u = await readJson(up);
    await writeJson(up, { ...u, role: m.role, platform: m.role === 'admin' ? 'super' : null });
  }
  await writeJson(cfgPath, {
    defaultProject: orgMeta.defaultProject || 'default',
    projects: keys,
    createdAt: cfg.createdAt,
    enforcePermissions: cfg.enforcePermissions ?? false,
    ...(cfg.testPolicy ? { testPolicy: cfg.testPolicy } : {}),
  });
  await fs.rm(path.join(root, 'orgs'), { recursive: true, force: true });
}
await fs.rm(path.join(root, '.migrate.lock'), { force: true });
console.log('downgraded to legacy layout; restart services to pick it up');
