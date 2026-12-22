import { describe, expect, it, vi } from 'vitest';

import { buildDatabaseUrl, disconnect, prisma, waitForDatabase } from '../db.js';

describe('waitForDatabase', () => {
  it('succeeds after repeated failures', async () => {
    let attempts = 0;
    const waits: number[] = [];
    const client = {
      $connect: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`offline ${attempts}`);
      },
    };

    await waitForDatabase(client, 10_000, async (ms) => {
      waits.push(ms);
    });

    expect(attempts).toBe(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it('fails once with a clear deadline error', async () => {
    const client = {
      $connect: async () => {
        throw new Error('database refused connection');
      },
    };

    await expect(waitForDatabase(client, 150, async () => {})).rejects.toThrow(
      'Database did not become reachable within 150ms',
    );
  });
});

describe('buildDatabaseUrl', () => {
  it('applies connection_limit and statement_timeout to a Postgres URL', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare';
    const result = buildDatabaseUrl(raw, {
      poolSize: 5,
      statementTimeoutMs: 10000,
    });

    const parsed = new URL(result);
    expect(parsed.searchParams.get('connection_limit')).toBe('5');
    expect(parsed.searchParams.get('statement_timeout')).toBe('10000');
    expect(parsed.protocol).toBe('postgresql:');
    expect(parsed.host).toBe('localhost:5432');
    expect(parsed.pathname).toBe('/sci_healthcare');
  });

  it('preserves existing query parameters on a Postgres URL', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare?schema=public&sslmode=require';
    const result = buildDatabaseUrl(raw, {
      poolSize: 10,
      statementTimeoutMs: 5000,
    });

    const parsed = new URL(result);
    expect(parsed.searchParams.get('schema')).toBe('public');
    expect(parsed.searchParams.get('sslmode')).toBe('require');
    expect(parsed.searchParams.get('connection_limit')).toBe('10');
    expect(parsed.searchParams.get('statement_timeout')).toBe('5000');
  });

  it('overwrites existing parameters if already in the Postgres URL', () => {
    const raw =
      'postgresql://sci:sci@localhost:5432/sci_healthcare?connection_limit=2&statement_timeout=1000';
    const result = buildDatabaseUrl(raw, {
      poolSize: 8,
      statementTimeoutMs: 15000,
    });

    const parsed = new URL(result);
    expect(parsed.searchParams.get('connection_limit')).toBe('8');
    expect(parsed.searchParams.get('statement_timeout')).toBe('15000');
  });

  it('leaves SQLite URLs completely untouched', () => {
    const sqliteUrls = ['file:./dev.db', 'file:../prisma/test.db', 'sqlite:./local.db'];

    for (const raw of sqliteUrls) {
      const result = buildDatabaseUrl(raw, {
        poolSize: 5,
        statementTimeoutMs: 10000,
      });
      expect(result).toBe(raw);
    }
  });

  it('returns raw URL unchanged when no options are provided', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare';
    expect(buildDatabaseUrl(raw)).toBe(raw);
    expect(buildDatabaseUrl(raw, {})).toBe(raw);
  });

  it('returns malformed postgres URL unchanged instead of throwing', () => {
    const malformed = 'postgresql://[::1';
    expect(buildDatabaseUrl(malformed, { poolSize: 5 })).toBe(malformed);
  });
});

describe('disconnect and default waitForDatabase sleep', () => {
  it('disconnect delegates to prisma.$disconnect', async () => {
    const spy = vi.spyOn(prisma, '$disconnect').mockResolvedValue();
    try {
      await disconnect();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('uses the default sleep helper when retrying within the deadline', async () => {
    let attempts = 0;
    const connector = {
      $connect: async () => {
        attempts += 1;
        throw new Error('still booting');
      },
    };
    await expect(waitForDatabase(connector, 20)).rejects.toThrow(
      'Database did not become reachable within 20ms',
    );
    expect(attempts).toBeGreaterThanOrEqual(1);
  });
});
