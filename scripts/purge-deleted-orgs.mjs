#!/usr/bin/env node
/**
 * Offline physical cleanup of soft-deleted organizations (D6: 30-day retention).
 * Backup-first and verified; never touches active/suspended orgs or recent deletes.
 *
 * Usage: node scripts/purge-deleted-orgs.mjs [root] [--yes] [--days 30]
 * STOP the web/MCP services before running with --yes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const yes = args.includes('--yes');
const days = Number(args[args.indexOf('--days') + 1]) || 30;
const root = path.resolve(args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--days') || process.env.NEXPLAN_BOARD || process.cwd());

const readJson = async (p) => JSON.parse(await fs.readFile(p, 'utf8'));
const walk = async (dir, base = dir) => {
  const out = [];
  for (const name of await fs.readdir(dir)) {
    const p = path.join(dir, name);
    if ((await fs.stat(p)).isDirectory()) out.push(...(await walk(p, base)));
    else out.push(path.relative(base, p));
  }
  return out.sort();
};
const hash = async (p) => createHash('sha256').update(await fs.readFile(p)).digest('hex');

const cfgPath = path.join(root, 'workspace.json');
const cfg = await readJson(cfgPath);
if (cfg.schema !== 2) {
  console.log('not a multi-org layout; nothing to purge');
  process.exit(0);
}
const cutoff = Date.now() - days * 86400_000;
const candidates = [];
for (const key of cfg.orgs ?? []) {
  const meta = await readJson(path.join(root, 'orgs', key, 'org.json')).catch(() => null);
  if (meta?.status === 'deleted' && new Date(meta.updatedAt).getTime() <= cutoff) candidates.push(key);
}
console.log(`purge candidates (deleted ≥ ${days}d): ${candidates.join(', ') || '(none)'}`);
if (!yes || !candidates.length) {
  console.log(yes ? 'nothing to do' : 'dry-run only; re-run with --yes to execute (services must be stopped)');
  process.exit(0);
}
const backupDir = path.join(root, `.purge-backup-${Date.now()}`);
await fs.mkdir(backupDir, { recursive: true });
for (const key of candidates) {
  const src = path.join(root, 'orgs', key);
  const dst = path.join(backupDir, key);
  await fs.cp(src, dst, { recursive: true });
  const a = await walk(src);
  const b = await walk(dst);
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`backup incomplete: ${key}`);
  for (const rel of a) if ((await hash(path.join(src, rel))) !== (await hash(path.join(dst, rel)))) throw new Error(`backup mismatch: ${key}/${rel}`);
}
for (const key of candidates) await fs.rm(path.join(root, 'orgs', key), { recursive: true, force: true });
cfg.orgs = (cfg.orgs ?? []).filter((k) => !candidates.includes(k));
await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
execFileSync('git', ['-C', root, 'add', '-A']);
execFileSync('git', ['-C', root, 'commit', '-m', `org: purge deleted ${candidates.join(', ')}`]);
console.log(`purged ${candidates.join(', ')}; verified backup at ${backupDir}`);
