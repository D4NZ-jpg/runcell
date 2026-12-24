import { describe, expect, it } from 'vitest';
import { createAccounts } from './accounts.js';

/** Opt in with `RUNCELL_PG_TEST_URL`, like the other Postgres suites. */
const connectionString = process.env.RUNCELL_PG_TEST_URL;

describe.runIf(Boolean(connectionString))('on a real Postgres', () => {
  it('creates the tables once when many processes start together', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString, max: 40 });
    const prefix = `accounts_race_${Date.now()}`;
    try {
      for (let round = 0; round < 10; round += 1) {
        const table = `${prefix}_${round}`;
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, () =>
            createAccounts({
              pool,
              encryptionKey: 'secret',
              table,
              credentialsTable: `${table}_c`,
            }).list(),
          ),
        );
        expect(results.filter(({ status }) => status === 'rejected')).toEqual(
          [],
        );
        await pool.query(
          `DROP TABLE "${table}", "${table}_c", "${table}_state"`,
        );
      }
    } finally {
      await pool.end();
    }
  }, 30_000);
});
