// Rebuild the durable article-image cache using authentic publisher media only.
// Run from the repository root: node backfill-images.js
const path = require('path');
const Database = require('better-sqlite3');
const { extractFullArticle, downloadVerifiedImage } = require('./lib/extract');

const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, 'fincapita.sqlite');
const db = new Database(dbPath);
db.pragma('foreign_keys = ON');

function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare('PRAGMA table_info(' + table + ')').all();
  if (!columns.some((item) => item.name === column)) {
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
  }
}

addColumnIfMissing('articles', 'image_verified', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('articles', 'image_attempts', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('articles', 'image_error', 'TEXT');
addColumnIfMissing('articles', 'image_next_retry_at', 'TEXT');

db.exec(
  'CREATE TABLE IF NOT EXISTS article_images (' +
  'article_id TEXT PRIMARY KEY NOT NULL, source_url TEXT NOT NULL, mime_type TEXT NOT NULL, ' +
  'sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL, ' +
  'FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE)'
);

const limit = Math.max(1, Math.min(Number(process.env.BACKFILL_LIMIT) || 100, 1000));
const rows = db.prepare(
  'SELECT a.id, a.original_url, a.title, a.summary, a.image_url, a.image_attempts, a.content_html ' +
  'FROM articles a LEFT JOIN article_images i ON i.article_id = a.id ' +
  'WHERE i.article_id IS NULL ORDER BY a.published_at DESC LIMIT ?'
).all(limit);

const saveImage = db.prepare(
  'INSERT OR REPLACE INTO article_images ' +
  '(article_id, source_url, mime_type, sha256, size_bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
);
const update = db.prepare(
  'UPDATE articles SET image_url = ?, image_verified = ?, image_attempts = ?, ' +
  'image_error = ?, image_next_retry_at = ? WHERE id = ?'
);

function nextRetryAt(attempt) {
  const delays = [2, 10, 30, 120, 360, 1440];
  const minutes = delays[Math.min(Math.max(attempt - 1, 0), delays.length - 1)];
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

(async () => {
  let verified = 0;
  let rejected = 0;

  try {
    for (const row of rows) {
      const attempts = Number(row.image_attempts || 0) + 1;
      try {
        let extracted = null;
        try {
          extracted = await extractFullArticle(row.original_url, {
            title: row.title,
            summary: row.summary,
          });
        } catch {
          // Still test the RSS-supplied image when article extraction is blocked.
        }

        const candidates = [...new Set([extracted?.imageUrl, row.image_url].filter(Boolean))];
        let asset = null;
        let lastError = null;
        for (const candidate of candidates) {
          try {
            asset = await downloadVerifiedImage(candidate, { maxBytes: 3 * 1024 * 1024 });
            if (asset) break;
          } catch (error) {
            lastError = String(error?.message || error).slice(0, 300);
          }
        }

        if (asset) {
          saveImage.run(
            row.id, asset.url, asset.contentType, asset.sha256,
            asset.sizeBytes, asset.buffer, new Date().toISOString()
          );
          update.run(asset.url, 1, attempts, null, null, row.id);
          verified += 1;
        } else {
          update.run(
            extracted?.imageUrl || row.image_url || null,
            0,
            attempts,
            lastError || 'No authentic raster image could be downloaded and verified',
            nextRetryAt(attempts),
            row.id
          );
          rejected += 1;
        }

        console.log('[image-backfill] ' + row.id + ': ' + (asset ? 'cached and verified' : 'still quarantined'));
      } catch (error) {
        update.run(
          row.image_url || null, 0, attempts,
          String(error?.message || error).slice(0, 300),
          nextRetryAt(attempts), row.id
        );
        rejected += 1;
        console.warn('[image-backfill] ' + row.id + ': ' + (error.message || error));
      }
    }

    const remaining = db.prepare(
      'SELECT COUNT(*) AS count FROM articles a LEFT JOIN article_images i ON i.article_id = a.id WHERE i.article_id IS NULL'
    ).get().count;
    console.log('[image-backfill] verified=' + verified + ', quarantined=' + rejected +
      ', checked=' + rows.length + ', remaining=' + remaining);
  } finally {
    db.close();
  }
})().catch((error) => {
  console.error('[image-backfill] fatal:', error);
  process.exitCode = 1;
});
