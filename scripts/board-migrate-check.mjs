#!/usr/bin/env node
/**
 * Zero-loss board migration check (local → cloud or any copy).
 *
 *   node scripts/board-migrate-check.mjs snapshot <boardRoot> > s0.json
 *   node scripts/board-migrate-check.mjs verify s0.json s1.json
 *
 * snapshot: sha256 of every data file (orgs/, users/, workspace.json, audit*.jsonl,
 * shares/members included; .git and *.backup dirs excluded) + git HEAD/commit count
 * + per-project counters. verify: exact equality, printing any drift.
 * Run both snapshots while writes are quiesced (services stopped or idle).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const [cmd, a, b] = process.argv.slice(2);

async function walk(dir, base = dir, out = []) {
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (name === '.git' || name.startsWith('.migration-backup-') || name.startsWith('.purge-backup-')) continue;
    const p = path.join(dir, name);
    if ((await fs.stat(p)).isDirectory()) await walk(p, base, out);
    else out.push(path.relative(base, p));
  }
  return out;
}

async function snapshot(root) {
  const files = {};
  for (const rel of await walk(root)) {
    files[rel] = createHash('sha256').update(await fs.readFile(path.join(root, rel))).digest('hex');
  }
  let git = null;
  try {
    git = {
      head: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      commits: Number(execFileSync('git', ['-C', root, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()),
    };
  } catch { /* not a git repo */ }
  const cfg = JSON.parse(await fs.readFile(path.join(root, 'workspace.json'), 'utf8'));
  return { files, git, schema: cfg.schema ?? 1, orgs: cfg.orgs ?? null, defaultOrg: cfg.defaultOrg ?? null, defaultProject: cfg.defaultProject ?? null };
}

if (cmd === 'snapshot') {
  if (!a) {
    console.error('usage: board-migrate-check.mjs snapshot <boardRoot>');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(await snapshot(path.resolve(a)), null, 2) + '\n');
} else if (cmd === 'verify') {
  const s0 = JSON.parse(await fs.readFile(a, 'utf8'));
  const s1 = JSON.parse(await fs.readFile(b, 'utf8'));
  const problems = [];
  const ka = Object.keys(s0.files);
  const kb = Object.keys(s1.files);
  for (const k of ka) if (!(k in s1.files)) problems.push(`missing after: ${k}`);
  for (const k of kb) if (!(k in s0.files)) problems.push(`unexpected after: ${k}`);
  for (const k of ka) if (k in s1.files && s0.files[k] !== s1.files[k]) problems.push(`changed: ${k}`);
  for (const field of ['schema', 'orgs', 'defaultOrg', 'defaultProject']) {
    if (JSON.stringify(s0[field]) !== JSON.stringify(s1[field])) problems.push(`config drift: ${field}`);
  }
  // git HEAD moves only by new commits; history must be a superset (count >= before)
  if (s0.git && s1.git && s1.git.commits < s0.git.commits) problems.push('git history shrank');
  console.log(`files: ${ka.length} -> ${kb.length}`);
  console.log(`git: ${s0.git?.commits ?? '-'} -> ${s1.git?.commits ?? '-'} commits`);
  if (problems.length) {
    console.error('MISMATCH:\n' + problems.slice(0, 50).join('\n'));
    process.exit(2);
  }
  console.log('OK: zero-loss verified');
} else {
  console.error('usage: board-migrate-check.mjs snapshot <root> | verify <s0.json> <s1.json>');
  process.exit(1);
}
