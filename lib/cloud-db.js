'use strict';
/*
 * Optional cloud database (Turso, free) for hosts without a permanent disk, such as Render's free plan.
 *
 * The server keeps working with its fast local SQLite database (in memory). With TURSO_DATABASE_URL
 * and TURSO_AUTH_TOKEN set:
 *   - on start, every table is loaded from Turso, so accounts and friends survive restarts;
 *   - every change (sign-up, friend request, YouTube sign-in…) is also written to Turso, in order,
 *     in the background. If Turso can't be reached it retries until it can.
 * Only one server may use a database at a time (that's how Render runs it).
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (v) => (typeof v === 'bigint' ? Number(v) : v === undefined ? null : v);

class CloudDb {
  constructor(client, log = console.log) {
    this.client = client;
    this.log = log;
    this.queue = [];
    this.busy = false;
    this.idle = [];
  }

  // Create the tables in Turso if needed, then copy all rows into the local database.
  async load(db, schemaSql, tables) {
    await this.client.executeMultiple(schemaSql);
    let total = 0;
    for (const t of tables) {
      const rs = await this.client.execute(`SELECT * FROM ${t}`);
      if (!rs.rows.length) continue;
      const cols = rs.columns;
      const ins = db.prepare(`INSERT OR REPLACE INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
      for (const row of rs.rows) ins.run(...cols.map((c) => plain(row[c])));
      total += rs.rows.length;
    }
    this.log(`  Database: Turso (${total} rows loaded)`);
  }

  push(sql, args) {
    this.queue.push({ sql, args: args.map(plain) });
    this.flush();
  }

  async flush() {
    if (this.busy) return;
    this.busy = true;
    let wait = 1000;
    while (this.queue.length) {
      const batch = this.queue.slice(0, 50);
      try {
        await this.client.batch(batch, 'write');
        this.queue.splice(0, batch.length);
        wait = 1000;
      } catch (e) {
        const sqlError = /SQLITE_|constraint|syntax/i.test(String(e.code || '') + ' ' + e.message);
        if (sqlError && batch.length > 1) {
          // find the bad statement: send them one by one
          for (const st of batch) {
            try { await this.client.execute(st); } catch (e2) { this.log('[db] skipped a change Turso refused: ' + e2.message); }
            this.queue.shift();
          }
        } else if (sqlError) {
          this.log('[db] skipped a change Turso refused: ' + e.message);
          this.queue.shift();
        } else {
          this.log(`[db] Turso not reachable (${e.message}); retrying`);
          await sleep(wait);
          wait = Math.min(wait * 2, 30000);
        }
      }
    }
    this.busy = false;
    for (const r of this.idle.splice(0)) r();
  }

  // resolves when every change has been saved (used before the server shuts down)
  drain(timeoutMs = 8000) {
    if (!this.queue.length && !this.busy) return Promise.resolve();
    return Promise.race([new Promise((r) => this.idle.push(r)), sleep(timeoutMs)]);
  }
}

function fromEnv(log) {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) return null;
  // libsql:// and https:// (Turso) use plain HTTP; file: is only for testing on this PC
  const { createClient } = require(url.startsWith('file:') ? '@libsql/client' : '@libsql/client/web');
  return new CloudDb(createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN }), log);
}

module.exports = { CloudDb, fromEnv };
