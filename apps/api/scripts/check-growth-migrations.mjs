/** Offline PostgreSQL smoke test. Never connects to DATABASE_URL. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Use the embedded Postgres bundled with the workspace's pinned Prisma CLI.
const require = createRequire(import.meta.url);
const cli = createRequire(require.resolve('prisma/build/index.js'));
const { PGlite } = createRequire(cli.resolve('@prisma/dev'))('@electric-sql/pglite');
const migrations = new URL('../prisma/migrations/', import.meta.url);
const paths = readdirSync(migrations, { withFileTypes: true }).filter(d => d.isDirectory() && /^\d/.test(d.name))
  .map(d => d.name).sort();
const db = new PGlite();
const rows = async sql => (await db.query(sql)).rows;
try {
  for (const path of paths) {
    if (path === '20270215000000_lifecycle_stage_batches') {
      await db.exec(`
        INSERT INTO "Workspace" (id, name, slug, "updatedAt") VALUES ('w', 'Test', 'test', now());
        INSERT INTO "LifecycleEmail" (id, "userId", key) VALUES ('legacy', 'owner', 'winback');
      `);
    }
    const sql = readFileSync(new URL(path + '/migration.sql', migrations), 'utf8');
    try { await db.exec(sql); }
    catch (error) { throw new Error('Migration failed in ' + path, { cause: error }); }
  }
  assert.deepEqual(await rows('SELECT status, attempts, "retryAt" FROM "LifecycleEmail"'),
    [{ status: 'ACCEPTED', attempts: 0, retryAt: null }]);
  await db.exec(`
    INSERT INTO "StageBatch" (id, worker, "samplesJson") VALUES ('sample','worker','{}');
    INSERT INTO "AutomationTrial" ("workspaceId","creatorId","expiresAt")
      VALUES ('w', 'creator', now() + interval '7 days');
  `);
  assert.equal((await rows('SELECT id FROM "StageBatch" WHERE "createdAt" IS NOT NULL')).length, 1);
  await assert.rejects(db.exec(`INSERT INTO "AutomationTrial" ("workspaceId","creatorId","expiresAt")
    VALUES ('w', 'other', now() + interval '1 day')`), { code: '23505' });
  const claim = `UPDATE "AutomationTrial" SET "clipsUsed" = "clipsUsed" + 1
    WHERE "workspaceId" = 'w' AND "stoppedAt" IS NULL AND "expiresAt" > now() AND "clipsUsed" < 5
    RETURNING "clipsUsed"`;
  for (let n = 1; n <= 5; n++) assert.deepEqual(await rows(claim), [{ clipsUsed: n }]);
  assert.deepEqual(await rows(claim), []);
  await db.exec(`DELETE FROM "Workspace" WHERE id = 'w'`);
  assert.deepEqual(await rows('SELECT * FROM "AutomationTrial"'), []);
  console.log('Verified', paths.length, 'migrations, legacy delivery state, worker samples and trial constraints.');
  const benchmark = readFileSync(new URL('./growth-benchmark.sql', import.meta.url), 'utf8');
  await db.exec(benchmark.replaceAll(":'activation'", "'2026-12-30 12:18:17.137148'"));
  console.log('Read-only growth benchmark SQL passed.');
} finally {
  await db.close();
}
