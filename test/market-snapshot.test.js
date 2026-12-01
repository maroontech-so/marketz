'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fincapita-market-snapshot-'));
const databasePath = path.join(directory, 'markets.sqlite');
process.env.DB_PATH = databasePath;
process.env.MANSA_API_KEY = 'snapshot-test-key';

const { getMarketDataSnapshot } = require('../lib/market-data');

const now = Date.now();
const sample = {
  nse: {
    available: true,
    providerConfigured: true,
    status: 'official',
    fetchedAt: new Date(now - 5000).toISOString(),
    indices: [{ code: 'NASI', name: 'Nairobi All Share Index', value: 140.2 }],
    stocks: [{ ticker: 'SCOM', name: 'Safaricom PLC', price: 20.5 }],
    history: { NASI: [{ date: '2026-11-30', value: 140.2 }] },
    movers: { gainers: [], losers: [] },
  },
  forex: {
    available: true,
    status: 'daily_reference',
    fetchedAt: new Date(now - 5000).toISOString(),
    asOf: new Date(now - 86400000).toISOString(),
    pairs: [{ code: 'USD', name: 'US Dollar', rate: 129.5, inverse: 0.00772 }],
  },
  bills: {
    available: true,
    status: 'on_offer',
    fetchedAt: new Date(now - 5000).toISOString(),
    treasuryBills: [{ tenorDays: 91, label: '91-day', issueNumber: '001', auctionDate: '2026-12-02', valueDate: '2026-12-04', previousAverageRate: 8.5 }],
  },
  cbr: {
    available: true,
    status: 'official',
    fetchedAt: new Date(now - 5000).toISOString(),
    rate: 9.0,
    history: [{ date: '2026-11-01', rate: 9.0 }],
  },
  inflation: {
    available: true,
    status: 'official',
    fetchedAt: new Date(now - 5000).toISOString(),
    month: 'November',
    year: 2026,
    annualAverage: 4.5,
    twelveMonth: 4.2,
    history: [{ date: '2026-11-01', value: 4.2, annualAverage: 4.5, twelveMonth: 4.2 }],
  },
};

test('returns the complete cached market snapshot synchronously without provider fetches', (t) => {
  const db = new Database(databasePath);
  const insert = db.prepare(
    'INSERT OR REPLACE INTO market_data_cache (key, value, cached_at, expires_at, retry_after, last_error) VALUES (?, ?, ?, ?, 0, NULL)'
  );
  for (const [key, value] of Object.entries(sample)) {
    insert.run(key, JSON.stringify(value), now - 5000, now + 60000);
  }
  db.close();

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => {
    throw new Error('Snapshot endpoint must not fetch providers.');
  };

  const started = process.hrtime.bigint();
  const snapshot = getMarketDataSnapshot();
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  assert.equal(snapshot.available, true);
  assert.equal(snapshot.cache.warming, false);
  assert.equal(snapshot.nse.stocks[0].ticker, 'SCOM');
  assert.equal(snapshot.nse.history.NASI[0].value, 140.2);
  assert.equal(snapshot.forex.pairs[0].rate, 129.5);
  assert.equal(snapshot.fixedIncome.treasuryBills[0].tenorDays, 91);
  assert.equal(snapshot.fixedIncome.centralBankRate.rate, 9.0);
  assert.equal(snapshot.fixedIncome.inflation.twelveMonth, 4.2);
  assert.ok(elapsedMs < 1000, 'SQLite snapshot read should not wait on network providers');
});

test('marks expired cached market observations stale without blocking the snapshot', () => {
  const db = new Database(databasePath);
  db.prepare('UPDATE market_data_cache SET expires_at = ? WHERE key = ?').run(Date.now() - 1, 'nse');
  db.close();

  const snapshot = getMarketDataSnapshot();
  assert.equal(snapshot.nse.stale, true);
  assert.equal(snapshot.nse.stocks[0].ticker, 'SCOM');
  assert.equal(snapshot.cache.warming, false);
});
