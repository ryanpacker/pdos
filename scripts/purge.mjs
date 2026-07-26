#!/usr/bin/env node
// Delete test/probe projects from the registry, snapshotting the deployment
// first. The snapshot is the only undo -- `projects:purge` cascades to every
// project-keyed table and Convex has no built-in rollback.
//
// Pass every project for a cleanup round in ONE invocation: each run exports
// once, so purging three projects one at a time would rotate the pre-cleanup
// snapshot out of the kept set.
//
// Usage:
//   node scripts/purge.mjs --id <_id> --name <expected name> \
//     [--id <_id> --name <expected name>]... [--keep 2]
//
// Snapshots land in backups/ (gitignored -- an export carries absolute paths
// and PR titles from consumer projects, which never belong in a public repo).

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const backupDir = join(repoRoot, "backups");
const PREFIX = "flight-rules-";

// Repeated --id/--name pairs: each --id opens an entry, --name closes it.
const targets = [];
let keep = 2;
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const value = process.argv[i + 1];
  if (!key.startsWith("--") || value === undefined) {
    console.error(`Bad argument: ${key}`);
    process.exit(1);
  }
  if (key === "--id") targets.push({ id: value });
  else if (key === "--name") {
    const current = targets[targets.length - 1];
    if (!current || current.name !== undefined) {
      console.error("--name must follow its own --id");
      process.exit(1);
    }
    current.name = value;
  } else if (key === "--keep") keep = Number(value);
  else {
    console.error(`Unknown flag: ${key}`);
    process.exit(1);
  }
}

if (!targets.length) {
  console.error("Nothing to purge: pass at least one --id/--name pair.");
  process.exit(1);
}
for (const target of targets) {
  if (!target.name) {
    console.error(`Missing --name for --id ${target.id}`);
    process.exit(1);
  }
}
if (!Number.isInteger(keep) || keep < 1) {
  console.error("--keep must be a positive integer");
  process.exit(1);
}

// 1. Snapshot. Timestamped so the names sort chronologically.
mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const snapshot = join(backupDir, `${PREFIX}${stamp}.zip`);
console.log(`Exporting snapshot to backups/${PREFIX}${stamp}.zip`);
execFileSync("npx", ["convex", "export", "--path", snapshot], {
  cwd: repoRoot,
  stdio: "inherit",
});

// 2. Rotate, only now that the new snapshot exists.
const snapshots = readdirSync(backupDir)
  .filter((f) => f.startsWith(PREFIX) && f.endsWith(".zip"))
  .sort()
  .reverse();
for (const stale of snapshots.slice(keep)) {
  rmSync(join(backupDir, stale));
  console.log(`Pruned old snapshot ${stale}`);
}

// 3. Purge. A name mismatch aborts that project without touching the others;
// the snapshot above still stands either way.
let failed = 0;
for (const { id, name } of targets) {
  try {
    const out = execFileSync(
      "npx",
      [
        "convex",
        "run",
        "projects:purge",
        JSON.stringify({ id, expectedName: name }),
      ],
      // Capture stderr rather than letting execFileSync pass it through, so a
      // failure is reported once, by us.
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    console.log(`Purged "${name}"\n${out.trim()}`);
  } catch (error) {
    failed += 1;
    console.error(`Failed to purge "${name}" (${id}):`);
    console.error((error.stderr || error.message).toString().trim());
  }
}
process.exit(failed ? 1 : 0);
