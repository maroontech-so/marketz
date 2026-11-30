// Reprocess missing/unverified article images using only publisher-owned media.
// Run from the repository root: node backfill-images.js
const path = require('path');
const Database = require('better-sqlite3');
const { extractFullArticle, verifyImageUrl } = require('./lib/extract');

const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, 'fincapita.sqlite');
const db = new Database(dbPath);
const columns = db.prepare('PRAGMA table_info(articles)').all();
if (!columns.some((column) => column.name === 'image_verified')) db.exec('ALTER TABLE articles ADD COLUMN image_verified INTEGER NOT NULL DEFAULT 0');
if (!columns.some((column) => column.name === 'image_attempts')) db.exec('ALTER TABLE articles ADD COLUMN image_attempts INTEGER NOT NULL DEFAULT 0');
if (!columns.some((column) => column.name === 'image_error')) db.exec('ALTER TABLE articles ADD COLUMN image_error TEXT');
const rows = db.prepare(`
  SELECT id, original_url, title, summary, image_url, image_attempts
    FROM articles
   WHERE image_verified = 0
   ORDER BY published_at DESC
`).all();

const update = db.prepare(`
  UPDATE articles
     SET image_url = ?, image_verified = ?, image_attempts = ?, image_error = ?
   WHERE id = ?
`);

(async () => {
  let verified = 0;
  let rejected = 0;
  for (const row of rows) {
    try {
      const extracted = await extractFullArticle(row.original_url, {
        title: row.title,
        summary: row.summary,
      });
      const candidates = [...new Set([extracted.imageUrl, row.image_url].filter(Boolean))];
      let image = null;
      for (const candidate of candidates) {
        image = await verifyImageUrl(candidate);
        if (image) break;
      }
      const attempts = Number(row.image_attempts || 0) + 1;
      update.run(
        image,
        image ? 1 : 0,
        attempts,
        image ? null : 'No authentic publisher image passed remote image validation',
        row.id
      );
      if (image) verified += 1;
      else rejected += 1;
      console.log(`[image-backfill] ${row.id}: ${image ? 'verified' : 'no verified image'}`);
    } catch (error) {
      const attempts = Number(row.image_attempts || 0) + 1;
      update.run(null, 0, attempts, String(error.message || error).slice(0, 300), row.id);
      rejected += 1;
      console.warn(`[image-backfill] ${row.id}: ${error.message}`);
    }
  }
  console.log(`[image-backfill] verified=${verified}, quarantined=${rejected}, checked=${rows.length}`);
  db.close();
})().catch((error) => {
  console.error('[image-backfill] fatal:', error);
  db.close();
  process.exitCode = 1;
});
