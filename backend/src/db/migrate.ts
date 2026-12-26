
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, closeDb, type DatabaseAdapter } from './pool.js';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getSchemaSql(): string {
  const schemaPath = path.resolve(__dirname, '../../db/schema.sql');
  return fs.readFileSync(schemaPath, 'utf-8');
}

/**
 * Schema creation is allowed only for local/test databases.
 * Production databases must use an explicitly reviewed,
 * non-destructive compatibility migration.
 */
export async function runMigrations(db?: DatabaseAdapter): Promise<void> {
  const adapter = db ?? getDb();

  if (process.env.NODE_ENV === 'production' && adapter.kind !== 'pglite') {
    logger.info(
      'Automatic schema migration skipped for production database. Existing data and schema are preserved.',
    );
    return;
  }

  let schemaSql = getSchemaSql();

  if (adapter.kind === 'pglite') {
    schemaSql = schemaSql.replace(
      /CREATE EXTENSION IF NOT EXISTS pgcrypto;\s*/gi,
      '',
    );
  }

  await adapter.exec(schemaSql);

  await adapter.query(
    `INSERT INTO matches (
       id, team_a, team_b, status, current_innings,
       overs_limit, toss_winner, toss_decision
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    ['demo', 'India', 'Australia', 'live', 1, 20, 'India', 'bat'],
  );

  logger.info('Local/test database schema verified', {
    adapter: adapter.kind,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runMigrations()
    .then(async () => {
      await closeDb();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error('Migration failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      await closeDb();
      process.exit(1);
    });
}
