// Reverse copy: new app (Postgres) -> legacy SQL Server, used once the store works in the new app and the
// legacy database is kept only as a backup.
//
//   hk-sync.exe --reverse             one pass now, then exit
//   hk-sync.exe --reverse --dry-run   count what a pass would change, write nothing
//   hk-sync.exe (SYNC_DIRECTION=to-legacy)  run forever, one pass a day at NIGHTLY_AT (HH:MM, store time)
//
// Each pass reads every row of every table in tables.mjs on both sides (the largest has under 100k rows),
// compares the columns both databases have, and makes legacy match: inserts rows that are missing,
// updates rows that differ, deletes rows the new app no longer has. Nothing is cached between passes.
//
// Safety:
// - A table that is empty in the new app is skipped entirely (legacy is left as it is).
// - Deletes are skipped for a table when they would remove more than MAX_DELETE_PERCENT of its legacy rows,
//   so a half-empty new database (for example during the cutover wipe) can't empty the backup.
// - Each table is written in its own transaction. A row legacy refuses (duplicate in a unique index,
//   missing parent) is logged by key and skipped; the next pass tries it again.
// - m_user.password is never written (see `exclude` in tables.mjs).
// - Ids are written as they are in the new app (IDENTITY_INSERT), so both databases keep the same ids.
// - Legacy columns the new app doesn't have keep their value on update, and on insert get their default,
//   or a neutral value when legacy requires one and has no default ('' / 0 / now / 'hk-sync' for *User).

import sql from 'mssql';

const MAX_DELETE_PERCENT = Number(process.env.MAX_DELETE_PERCENT ?? 20);

const pad = (n, w = 2) => String(n).padStart(w, '0');
const localText = (d, withTime) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
  (withTime ? ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : '');

const NUMERIC = new Set(['int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal', 'numeric', 'money', 'smallmoney', 'float', 'real']);
const DATEONLY = new Set(['date']);
const DATETIME = new Set(['datetime', 'datetime2', 'smalldatetime', 'datetimeoffset']);
const TEXT = new Set(['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext']);

// One comparable text per value, by the legacy column's type, so the same value read from SQL Server and
// from Postgres compares equal (numeric strings vs numbers, bit vs boolean, padded char, datetime rounding).
function normalizer(type) {
  if (NUMERIC.has(type)) {
    return (v) => {
      if (v == null) return null;
      if (typeof v === 'boolean') return v ? '1' : '0';
      const n = Number(v);
      return Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : String(v);
    };
  }
  if (DATEONLY.has(type)) return (v) => (v == null ? null : v instanceof Date ? localText(v, false) : String(v).slice(0, 10));
  // legacy datetime keeps 1/300 s, so compare to the second
  if (DATETIME.has(type)) return (v) => (v == null ? null : v instanceof Date ? localText(v, true) : String(v).slice(0, 19));
  if (TEXT.has(type)) return (v) => (v == null ? null : String(v).replace(/\s+$/, ''));
  // SQL Server returns GUIDs in upper case, Postgres in lower case
  if (type === 'uniqueidentifier') return (v) => (v == null ? null : String(v).toLowerCase());
  return (v) => (v == null ? null : Buffer.isBuffer(v) ? v.toString('base64') : String(v));
}

// Value for a legacy column that requires one, has no default, and gets none from the new app.
function filler(col) {
  if (NUMERIC.has(col.type)) return 0;
  if (DATEONLY.has(col.type) || DATETIME.has(col.type)) return new Date();
  if (col.type === 'uniqueidentifier') return crypto.randomUUID();
  if (TEXT.has(col.type)) return /user$/i.test(col.name) ? 'hk-sync' : '';
  return null;
}

async function legacyColumns(legacyPool) {
  const r = await legacyPool.request().query(`
    SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS name, c.DATA_TYPE AS type,
           CASE WHEN c.IS_NULLABLE = 'NO' AND c.COLUMN_DEFAULT IS NULL THEN 1 ELSE 0 END AS required,
           COLUMNPROPERTY(OBJECT_ID('dbo.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') AS isIdentity,
           COLUMNPROPERTY(OBJECT_ID('dbo.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsComputed') AS isComputed
      FROM INFORMATION_SCHEMA.COLUMNS c WHERE c.TABLE_SCHEMA = 'dbo'`);
  const byTable = new Map();
  for (const row of r.recordset) {
    const t = row.t.toLowerCase();
    if (!byTable.has(t)) byTable.set(t, new Map());
    byTable.get(t).set(row.name.toLowerCase(), row);
  }
  return byTable;
}

const b = (name) => `[${name.replace(/]/g, ']]')}]`;
const q = (name) => `"${name}"`;

// Reads one table from both sides and works out what legacy needs. Returns the plan of changes.
async function diffTable(ctx, plan, cols) {
  const meta = plan.cols.map((c) => cols.get(c));
  const norms = meta.map((m) => normalizer(m.type));
  const keyCols = plan.pk;
  const keyNorms = keyCols.map((c) => normalizer(cols.get(c).type));
  const keyOf = (row) => JSON.stringify(keyCols.map((c, i) => keyNorms[i](row[c])));
  const hashOf = (row) => JSON.stringify(plan.cols.map((c, i) => norms[i](row[c])));

  const pgRows = (await ctx.pgPool.query(`SELECT ${plan.cols.map(q).join(',')} FROM ${q(plan.name)}`)).rows;
  const select = plan.cols.map((c) => `${b(plan.legacyName(c))} AS ${b(c)}`).join(', ');
  const legacyRows = (await ctx.legacyPool.request().query(`SELECT ${select} FROM [dbo].${b(plan.legacyTable)}`)).recordset;

  const legacy = new Map(legacyRows.map((r) => [keyOf(r), hashOf(r)]));
  const inserts = [];
  const updates = [];
  const seen = new Set();
  for (const row of pgRows) {
    const k = keyOf(row);
    seen.add(k);
    const h = legacy.get(k);
    if (h === undefined) inserts.push(row);
    else if (h !== hashOf(row)) updates.push(row);
  }
  const deletes = legacyRows.filter((r) => !seen.has(keyOf(r)));
  return { pgCount: pgRows.length, legacyCount: legacyRows.length, inserts, updates, deletes, keyOf };
}

async function applyTable(ctx, plan, cols, d, opts) {
  const tbl = `[dbo].${b(plan.legacyTable)}`;
  const writable = plan.cols.filter((c) => !cols.get(c).isComputed);
  const identity = [...cols.values()].find((c) => c.isIdentity);
  const identityCopied = identity && writable.includes(identity.name.toLowerCase());
  const nonKey = writable.filter((c) => !plan.pk.includes(c) && !(identity && c === identity.name.toLowerCase()));
  // legacy-only columns that must get a value on insert
  const extraRequired = [...cols.values()].filter(
    (c) => c.required && !c.isIdentity && !c.isComputed && !plan.cols.includes(c.name.toLowerCase()),
  );
  const valueFor = (row, c) => {
    const v = row[c];
    if (v != null) return v;
    const m = cols.get(c);
    return m.required ? filler(m) : null;
  };

  const tx = new sql.Transaction(ctx.legacyPool);
  await tx.begin();
  const failed = [];
  let ins = 0, upd = 0, del = 0;
  const exec = async (text, params, row) => {
    const req = new sql.Request(tx);
    params.forEach((v, i) => req.input(`p${i}`, v));
    try {
      await req.query(text);
      return true;
    } catch (err) {
      failed.push(`${d.keyOf(row)}: ${String(err.message).slice(0, 160)}`);
      return false;
    }
  };
  try {
    await new sql.Request(tx).batch('SET XACT_ABORT OFF');
    const where = plan.pk.map((c, i) => `${b(plan.legacyName(c))} = @k${i}`).join(' AND ');
    const keyParams = (req, row) => plan.pk.forEach((c, i) => req.input(`k${i}`, row[c]));

    if (opts.deletes) {
      for (const row of d.deletes) {
        const req = new sql.Request(tx);
        keyParams(req, row);
        try {
          await req.query(`DELETE FROM ${tbl} WHERE ${where}`);
          del++;
        } catch (err) {
          failed.push(`${d.keyOf(row)}: ${String(err.message).slice(0, 160)}`);
        }
      }
    }
    for (const row of d.updates) {
      if (!nonKey.length) continue;
      const req = new sql.Request(tx);
      keyParams(req, row);
      nonKey.forEach((c, i) => req.input(`p${i}`, valueFor(row, c)));
      try {
        await req.query(`UPDATE ${tbl} SET ${nonKey.map((c, i) => `${b(plan.legacyName(c))} = @p${i}`).join(', ')} WHERE ${where}`);
        upd++;
      } catch (err) {
        failed.push(`${d.keyOf(row)}: ${String(err.message).slice(0, 160)}`);
      }
    }
    if (d.inserts.length) {
      const insCols = writable.filter((c) => identityCopied || !(identity && c === identity.name.toLowerCase()));
      const names = [...insCols.map((c) => b(plan.legacyName(c))), ...extraRequired.map((c) => b(c.name))];
      const text = `INSERT INTO ${tbl} (${names.join(', ')}) VALUES (${names.map((_, i) => `@p${i}`).join(', ')})`;
      if (identityCopied) await new sql.Request(tx).batch(`SET IDENTITY_INSERT ${tbl} ON`);
      for (const row of d.inserts) {
        const params = [...insCols.map((c) => valueFor(row, c)), ...extraRequired.map((c) => filler(c))];
        if (await exec(text, params, row)) ins++;
      }
      if (identityCopied) await new sql.Request(tx).batch(`SET IDENTITY_INSERT ${tbl} OFF`);
    }
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  }
  return { ins, upd, del, failed };
}

export async function runReverse(ctx, { dryRun = false } = {}) {
  const { log } = ctx;
  log(`reverse pass${dryRun ? ' (dry run, nothing is written)' : ''}: new app -> legacy`);
  const plans = await ctx.loadPlans();
  const legacyMeta = await legacyColumns(ctx.legacyPool);

  // read and compare everything first, so deletes can run children-first and inserts parents-first
  const diffs = new Map();
  let failedTables = 0;
  for (const plan of plans) {
    try {
      diffs.set(plan.name, await diffTable(ctx, plan, legacyMeta.get(plan.name)));
    } catch (err) {
      failedTables++;
      log(`${plan.name}: FAILED reading ${err.message}`);
    }
  }

  const deletesAllowed = new Map();
  for (const plan of plans) {
    const d = diffs.get(plan.name);
    if (!d) continue;
    const pct = d.legacyCount ? (100 * d.deletes.length) / d.legacyCount : 0;
    let allowed = true;
    if (d.pgCount === 0 && d.legacyCount > 0) {
      log(`${plan.name}: WARNING empty in the new app, table skipped (legacy keeps its ${d.legacyCount} rows)`);
      diffs.delete(plan.name);
      continue;
    }
    if (d.deletes.length > 50 && pct > MAX_DELETE_PERCENT) {
      allowed = false;
      log(`${plan.name}: WARNING ${d.deletes.length} deletes (${pct.toFixed(0)}% of legacy) over the ${MAX_DELETE_PERCENT}% limit, deletes skipped`);
    }
    deletesAllowed.set(plan.name, allowed);
    log(`${plan.name}: new app ${d.pgCount}, legacy ${d.legacyCount} -> ${d.inserts.length} to insert, ${d.updates.length} to update, ${allowed ? d.deletes.length : 0} to delete`);
  }
  if (dryRun) return failedTables === 0;

  const results = new Map();
  // pass 1: deletes, children before parents
  for (const plan of [...plans].reverse()) {
    const d = diffs.get(plan.name);
    if (!d || !deletesAllowed.get(plan.name) || !d.deletes.length) continue;
    try {
      const r = await applyTable(ctx, plan, legacyMeta.get(plan.name), { ...d, inserts: [], updates: [] }, { deletes: true });
      results.set(plan.name, r);
    } catch (err) {
      failedTables++;
      log(`${plan.name}: FAILED deleting ${err.message}`);
    }
  }
  // pass 2: updates and inserts, parents before children
  for (const plan of plans) {
    const d = diffs.get(plan.name);
    if (!d || (!d.inserts.length && !d.updates.length)) continue;
    try {
      const r = await applyTable(ctx, plan, legacyMeta.get(plan.name), { ...d, deletes: [] }, { deletes: false });
      const prev = results.get(plan.name);
      results.set(plan.name, prev ? { ...r, del: prev.del, failed: [...prev.failed, ...r.failed] } : r);
    } catch (err) {
      failedTables++;
      log(`${plan.name}: FAILED writing ${err.message}`);
    }
  }
  let skipped = 0;
  for (const [name, r] of results) {
    log(`${name}: ${r.ins} inserted, ${r.upd} updated, ${r.del} deleted${r.failed.length ? `, ${r.failed.length} skipped` : ''}`);
    for (const f of r.failed.slice(0, 20)) log(`  skipped ${name} ${f}`);
    if (r.failed.length > 20) log(`  ... and ${r.failed.length - 20} more`);
    skipped += r.failed.length;
  }
  log(`reverse pass done: ${results.size} table(s) changed, ${skipped} row(s) skipped, ${failedTables} table(s) failed`);
  return failedTables === 0;
}

// Nightly full backup file of the new app's database, for the data legacy has no tables for (and as the real
// restore point). Needs pg_dump from the PostgreSQL command line tools, same major version as Supabase or newer:
//   PG_DUMP=C:\Program Files\PostgreSQL\17\bin\pg_dump.exe   BACKUP_DIR=D:\HarmonyBackup   BACKUP_KEEP_DAYS=30
// Writes <BACKUP_DIR>\hk-YYYY-MM-DD.dump (custom format: pg_restore reads it) and removes files older than
// BACKUP_KEEP_DAYS. Skipped when PG_DUMP or BACKUP_DIR is not set.
export async function runDump({ log, env = process.env }) {
  if (!env.PG_DUMP || !env.BACKUP_DIR) return true;
  const { execFile } = await import('node:child_process');
  const { mkdirSync, readdirSync, statSync, unlinkSync, renameSync } = await import('node:fs');
  const { join } = await import('node:path');
  mkdirSync(env.BACKUP_DIR, { recursive: true });
  const file = join(env.BACKUP_DIR, `hk-${localText(new Date(), false)}.dump`);
  const tmp = `${file}.part`;
  const ok = await new Promise((resolve) => {
    execFile(
      env.PG_DUMP,
      ['--format=custom', '--no-owner', '--no-privileges', '--schema=public', `--file=${tmp}`, `--dbname=${env.DATABASE_URL}`],
      { env: { ...env, PGSSLMODE: env.PG_SSL === 'false' ? 'disable' : 'require' }, timeout: 60 * 60000 },
      (err, _out, stderr) => {
        if (err) log(`backup file FAILED ${String(stderr || err.message).trim().slice(0, 300)}`);
        resolve(!err);
      },
    );
  });
  if (!ok) return false;
  renameSync(tmp, file);
  log(`backup file written: ${file} (${Math.round(statSync(file).size / 1024)} KB)`);
  const keepMs = Number(env.BACKUP_KEEP_DAYS ?? 30) * 86400000;
  for (const name of readdirSync(env.BACKUP_DIR)) {
    if (!/^hk-\d{4}-\d{2}-\d{2}\.dump$/.test(name)) continue;
    const p = join(env.BACKUP_DIR, name);
    if (Date.now() - statSync(p).mtimeMs > keepMs) {
      unlinkSync(p);
      log(`old backup file removed: ${name}`);
    }
  }
  return true;
}

// Milliseconds until the next HH:MM, store-local time.
export function msUntil(hhmm) {
  const [h, m] = String(hhmm || '23:00').split(':').map(Number);
  const now = new Date();
  const next = new Date(now);
  next.setHours(h, m || 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next - now;
}
