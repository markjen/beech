// Staging rehearsal driver (plan §8.3/§9, #330). Runbook:
// docs/FIRESTORE_REHEARSAL.md.
//
// Modes:
//   --local   (default) Synthetic rehearsal, no cloud: seed a PGlite
//             fixture, dry-run, write to the in-memory target, verify
//             with the independent verifier, re-run for idempotency,
//             print the timing record as JSON. This is the only mode
//             that executes without a guard.
//   --plan --database=fs-rehearsal-YYYYMMDD
//             Print the gated cloud command plan (fresh named DB in
//             beech-staging, composite indexes, TTL, migrator
//             write+verify). Mutates nothing.
//   --cloud --database=fs-rehearsal-YYYYMMDD --execute-cloud
//             Execute the plan. Requires
//             REHEARSAL_ALLOW_STAGING_MUTATION=<database> exactly.
//             Production is refused unconditionally; the migrator's
//             own staging allowlist guard also applies.
//
// Usage: npm run build && node scripts/firestore-rehearsal.mjs [--local]
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createPgliteDb } from '../build/db.js';
import { migrate } from '../build/migrations.js';
import { dryRun } from '../build/migrate/manifest.js';
import {
  assertRehearsalCloudGuard,
  rehearsalCloudPlan,
} from '../build/migrate/rehearsal.js';
import { MemoryMigrationTarget } from '../build/migrate/target.js';
import { migrateCopy } from '../build/migrate/write.js';
import { redactedReport, verifyMigration } from '../build/migrate/verify.js';

const argv = process.argv.slice(2);
// Refuse unknown flags like the migrator CLI: a typo'd --clodu must
// not silently fall through to the local rehearsal.
const KNOWN_FLAGS = new Set(['--local', '--plan', '--cloud', '--execute-cloud']);
const KNOWN_OPTS = ['--database=', '--project='];
for (const arg of argv) {
  if (!KNOWN_FLAGS.has(arg) && !KNOWN_OPTS.some((o) => arg.startsWith(o))) {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}
const MIGRATOR_PATH = fileURLToPath(new URL('./migrate-to-firestore.mjs', import.meta.url));
const flag = (name) => argv.includes(name);
const opt = (name) => argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

async function localRehearsal() {
  const startedAt = new Date().toISOString();
  const phasesMs = {};
  const phase = async (name, fn) => {
    const t0 = performance.now();
    const out = await fn();
    phasesMs[name] = Math.round(performance.now() - t0);
    return out;
  };

  const db = await createPgliteDb();
  try {
    await phase('schema', () => migrate(db));
    const NOW = 1_700_000_000_000;
    const seedUser = async (name, credit, debt) => {
      const id = randomUUID();
      const code = id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
      await db.query(
        'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at, credit_cents, creator_credit_debt_cents) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, 'dev', id, name, code, NOW, credit, debt],
      );
      return { id, code };
    };
    await phase('seed', async () => {
      const owner = await seedUser('Rehearsal Owner', 300, 50);
      const guest = await seedUser('Rehearsal Guest', 0, 0);
      const beachId = randomUUID();
      const beachCode = beachId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
      await db.query(
        'INSERT INTO beach (id, owner_id, code, name, home, on_shore, sand, created_at) VALUES ($1,$2,$3,$4,true,true,$5,$6)',
        [beachId, owner.id, beachCode, 'rehearsal', Buffer.from([1, 2, 3, 4, 5]), NOW],
      );
      await db.query('INSERT INTO favorites (user_id, beach_id, created_at) VALUES ($1,$2,$3)', [guest.id, beachId, NOW]);
      await db.query('INSERT INTO star_first (user_id, beach_id, at) VALUES ($1,$2,$3)', [guest.id, beachId, NOW]);
      await db.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1,$2,$3)', [owner.id, guest.id, NOW]);
      await db.query(
        "INSERT INTO inbox (user_id, kind, actor_id, beach_id, count, day, created_at) VALUES ($1,'star',$2,$3,2,'2023-11-14',$4)",
        [owner.id, guest.id, beachId, NOW],
      );
      await db.query(
        "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents) VALUES ($1,'shell',7,'pull',$2,10)",
        [owner.id, NOW],
      );
      await db.query(
        "INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at) VALUES ($1,'pack',300,'r1',$2)",
        [owner.id, NOW],
      );
    });

    const manifest = await phase('dryRun', () =>
      dryRun(db, { runId: randomUUID(), fencingToken: randomUUID(), sourceSnapshot: 'synthetic-fixture' }),
    );
    const target = new MemoryMigrationTarget();
    const first = await phase('write', () =>
      migrateCopy(db, target, {
        runId: 'rehearsal-local-1', fencingToken: randomUUID(),
        sourceSnapshot: 'synthetic-fixture', pageSize: 2, batchDocs: 5,
      }),
    );
    const report = await phase('verify', async () => verifyMigration(db, await target.scan()));
    const second = await phase('rerun', () =>
      migrateCopy(db, target, {
        runId: 'rehearsal-local-2', fencingToken: randomUUID(),
        sourceSnapshot: 'synthetic-fixture', pageSize: 2, batchDocs: 5,
      }),
    );
    const idempotent =
      second.manifest.manifestHash === first.manifest.manifestHash && second.docsDeleted === 0;
    const timing = {
      runId: 'rehearsal-local',
      database: '(memory)',
      sourceSnapshot: 'synthetic-fixture',
      startedAt,
      phasesMs,
      docsWritten: first.docsWritten,
      docsDeleted: second.docsDeleted,
      verifyOk: report.ok && idempotent,
      manifestHash: first.manifest.manifestHash,
      notes: [
        `dry-run tables=${manifest.tables.length}`,
        `idempotent rerun=${idempotent}`,
        'synthetic local only; cloud phases (db create, index build, TTL, Cloud Run smoke) not measured',
      ],
    };
    console.log(JSON.stringify({ timing, report: redactedReport(report) }, null, 2));
    if (!report.ok || !idempotent) process.exitCode = 3;
  } finally {
    await db.close();
  }
}

function cloudPlan(database) {
  for (const cmd of rehearsalCloudPlan(database, MIGRATOR_PATH)) console.log(cmd.join(' '));
}

async function main() {
  if (flag('--plan') || flag('--cloud')) {
    const database = opt('--database') ?? '';
    // Plan mode validates naming/project but never executes; cloud
    // mode additionally requires --execute-cloud + the guard env.
    assertRehearsalCloudGuard({
      project: opt('--project') ?? 'beech-staging',
      database,
      executeCloud: flag('--cloud') ? flag('--execute-cloud') : true,
      guardEnv: flag('--cloud')
        ? process.env.REHEARSAL_ALLOW_STAGING_MUTATION
        : database,
    });
    if (flag('--plan')) {
      cloudPlan(database);
      console.error('plan only — nothing mutated. See docs/FIRESTORE_REHEARSAL.md');
      return;
    }
    for (const cmd of rehearsalCloudPlan(database, MIGRATOR_PATH)) {
      console.error(`+ ${cmd.join(' ')}`);
      execFileSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });
    }
    return;
  }
  await localRehearsal();
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 2;
});
