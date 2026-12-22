import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  parseRecordArgs,
  recordRpcPages,
  type RecordedPage,
} from '../scripts/record-rpc-fixtures.js';

class ExitSignal extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function runScript(
  scriptPath: string,
  argv: string[],
  setupMocks?: () => void,
  opts: { throwOnExit?: boolean } = {},
): Promise<{ exitCode: number | undefined; exitCodeProp: number | string | undefined }> {
  const savedArgv = process.argv;
  const savedExitCode = process.exitCode;
  process.argv = ['node', scriptPath, ...argv];
  process.exitCode = undefined;

  let exitCode: number | undefined;
  let exited = false;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    if (!exited) {
      exited = true;
      exitCode = code ?? 0;
      if (opts.throwOnExit) throw new ExitSignal(exitCode);
    }
    return undefined as never;
  }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  vi.resetModules();
  setupMocks?.();

  let exitCodeProp: number | string | undefined;
  try {
    await import(scriptPath);
    await flush();
  } catch (err) {
    if (!(err instanceof ExitSignal)) throw err;
  } finally {
    exitCodeProp = process.exitCode;
    process.argv = savedArgv;
    process.exitCode = savedExitCode;
    exitSpy.mockRestore();
    vi.doUnmock('../db.js');
    vi.doUnmock('../stellar/client.js');
    vi.doUnmock('../stellar/paging.js');
    vi.doUnmock('../stellar/events.js');
    vi.doUnmock('../stellar/failed.js');
    vi.doUnmock('../stellar/indexer.js');
    vi.doUnmock('../stellar/rpc-pool.js');
    vi.doUnmock('../stellar/reconcile.js');
    vi.doUnmock('../stellar/reconcile-registry.js');
    vi.doUnmock('../lib/snapshot.js');
    vi.doUnmock('../lib/referential-integrity.js');
    vi.doUnmock('../lib/retention.js');
    vi.doUnmock('../lib/daily-stats.js');
    vi.doUnmock('../lib/metrics.js');
  }
  return { exitCode, exitCodeProp };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('record-rpc-fixtures helpers', () => {
  it('parses CLI flags and falls back to defaults', () => {
    const defaults = parseRecordArgs([]);
    expect(defaults.pageSize).toBe(100);
    expect(defaults.maxPages).toBe(5);
    expect(defaults.startLedger).toBeGreaterThanOrEqual(1);

    const parsed = parseRecordArgs([
      '--from',
      '500',
      '--page-size',
      '25',
      '--max-pages',
      '3',
      '--out',
      '/tmp/rpc-out',
    ]);
    expect(parsed).toEqual({
      startLedger: 500,
      pageSize: 25,
      maxPages: 3,
      outDir: path.resolve('/tmp/rpc-out'),
    });
  });

  it('records pages across cursors and stops on short pages or maxPages', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sci-rpc-record-'));
    try {
      const getEvents = vi
        .fn()
        .mockResolvedValueOnce({
          events: [{ id: 'e1' }, { id: 'e2' }],
          latestLedger: 200,
          cursor: 'cur-1',
        })
        .mockResolvedValueOnce({
          events: [{ id: 'e3' }],
          latestLedger: 205,
          cursor: 'cur-2',
        });

      const pages = await recordRpcPages({ getEvents, getLatestLedger: vi.fn() } as never, {
        startLedger: 100,
        pageSize: 2,
        maxPages: 5,
        outDir: dir,
        contracts: ['C'.repeat(56)],
      });

      expect(pages).toBe(2);
      expect(getEvents).toHaveBeenCalledTimes(2);
      const p1 = JSON.parse(readFileSync(path.join(dir, 'page-1.json'), 'utf8')) as RecordedPage;
      const p2 = JSON.parse(readFileSync(path.join(dir, 'page-2.json'), 'utf8')) as RecordedPage;
      expect(p1._provenance.page).toBe(1);
      expect(p1.response.events).toHaveLength(2);
      expect(p2._provenance.page).toBe(2);
      expect(p2.response.events).toHaveLength(1);

      // Default contracts + missing cursor stops after page 1.
      const single = await recordRpcPages(
        {
          getEvents: vi.fn().mockResolvedValue({ events: [{ id: 'e1' }], latestLedger: 210 }),
          getLatestLedger: vi.fn(),
        } as never,
        { startLedger: 100, pageSize: 1, maxPages: 3, outDir: dir },
      );
      expect(single).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('operational CLI scripts', () => {
  it('backfill.ts validates arguments, handles archive/live ranges, errors and cursor updates', async () => {
    // Missing --from exits 1.
    const noFrom = await runScript('../scripts/backfill.ts', [], undefined, { throwOnExit: true });
    expect(noFrom.exitCode).toBe(1);

    // --to < --from exits 1.
    const badTo = await runScript(
      '../scripts/backfill.ts',
      ['--from', '200', '--to', '100'],
      () => {
        vi.doMock('../db.js', () => ({
          waitForDatabase: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined),
          prisma: {},
        }));
        vi.doMock('../stellar/client.js', () => ({
          server: { getHealth: vi.fn().mockResolvedValue({ oldestLedger: 50, latestLedger: 300 }) },
        }));
      },
      { throwOnExit: true },
    );
    expect(badTo.exitCode).toBe(1);

    // --from < oldestLedger without archive URL exits 1.
    const noArchive = await runScript(
      '../scripts/backfill.ts',
      ['--from', '10', '--to', '50'],
      () => {
        vi.doMock('../db.js', () => ({
          waitForDatabase: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined),
          prisma: {},
        }));
        vi.doMock('../stellar/client.js', () => ({
          server: {
            getHealth: vi.fn().mockResolvedValue({ oldestLedger: 100, latestLedger: 300 }),
          },
        }));
      },
      { throwOnExit: true },
    );
    expect(noArchive.exitCode).toBe(1);

    // Full backfill run across archive + live ranges with applied, skipped, failed and out-of-range events.
    const savedArchive = process.env.INDEXER_ARCHIVE_RPC_URL;
    const savedSponsor = process.env.SPONSOR_CONTRACT_ID;
    process.env.INDEXER_ARCHIVE_RPC_URL = 'https://archive.example/rpc';
    process.env.SPONSOR_CONTRACT_ID = 'C'.repeat(56);
    try {
      const upsert = vi.fn().mockResolvedValue({});
      const recordFailure = vi.fn().mockResolvedValue(undefined);
      const applyEvent = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('projection boom'));
      const collectEvents = vi
        .fn()
        .mockResolvedValueOnce({
          events: [
            { id: 'ok-1', ledger: 90 },
            { id: 'skip-null', ledger: 91 },
            { id: 'fail-1', ledger: 92 },
          ],
          throughLedger: 95,
          hasMore: true,
        })
        .mockResolvedValueOnce({
          events: [{ id: 'beyond', ledger: 120 }],
          throughLedger: 99,
          hasMore: false,
        })
        .mockResolvedValueOnce({
          events: [],
          throughLedger: 110,
          hasMore: false,
        });

      await runScript('../scripts/backfill.ts', ['--from', '90', '--to', '110'], () => {
        vi.doMock('../db.js', () => ({
          waitForDatabase: vi.fn().mockResolvedValue(undefined),
          disconnect: vi.fn().mockResolvedValue(undefined),
          prisma: {
            indexerState: {
              findUnique: vi.fn().mockResolvedValue({ id: 1, lastLedger: 105 }),
              upsert,
            },
          },
        }));
        vi.doMock('../stellar/client.js', () => ({
          server: {
            getHealth: vi.fn().mockResolvedValue({ oldestLedger: 100, latestLedger: 110 }),
          },
        }));
        vi.doMock('../stellar/rpc-pool.js', () => ({
          createServer: vi.fn().mockReturnValue({ archive: true }),
        }));
        vi.doMock('../stellar/paging.js', () => ({ collectEvents }));
        vi.doMock('../stellar/events.js', () => ({
          decodeEvent: vi.fn((raw: { id: string; ledger: number }) =>
            raw.id === 'skip-null' ? null : { id: raw.id, name: 'test_evt', ledger: raw.ledger },
          ),
        }));
        vi.doMock('../stellar/failed.js', () => ({ recordFailure }));
        vi.doMock('../stellar/indexer.js', () => ({
          Indexer: class {
            applyEvent = applyEvent;
          },
        }));
      });

      expect(collectEvents).toHaveBeenCalledTimes(3);
      expect(recordFailure).toHaveBeenCalledTimes(1);
      expect(upsert).toHaveBeenCalledTimes(1);
    } finally {
      if (savedArchive === undefined) delete process.env.INDEXER_ARCHIVE_RPC_URL;
      else process.env.INDEXER_ARCHIVE_RPC_URL = savedArchive;
      if (savedSponsor === undefined) delete process.env.SPONSOR_CONTRACT_ID;
      else process.env.SPONSOR_CONTRACT_ID = savedSponsor;
    }

    // Fatal error in main exits 1.
    const crashed = await runScript('../scripts/backfill.ts', ['--from', '100'], () => {
      vi.doMock('../db.js', () => ({
        waitForDatabase: vi.fn().mockRejectedValue(new Error('db down')),
        disconnect: vi.fn(),
        prisma: {},
      }));
    });
    expect(crashed.exitCode).toBe(1);
  });

  it('reconcile.ts supports voucher/provider flags, sample validation and exit codes', async () => {
    const badSample = await runScript('../scripts/reconcile.ts', ['--sample=-1'], undefined, {
      throwOnExit: true,
    });
    expect(badSample.exitCode).toBe(1);

    // Default (both vouchers + providers), clean -> exit 0.
    const ok = await runScript('../scripts/reconcile.ts', [], () => {
      vi.doMock('../db.js', () => ({
        disconnect: vi.fn().mockResolvedValue(undefined),
        prisma: { reconcileMismatch: { count: vi.fn().mockResolvedValue(0) } },
      }));
      vi.doMock('../stellar/reconcile.js', () => ({
        readVoucherFromChain: vi.fn(),
        readVoucherOptionsFromChain: vi.fn(),
        reconcile: vi.fn().mockResolvedValue({ checked: 5, matched: 5 }),
      }));
      vi.doMock('../stellar/reconcile-registry.js', () => ({
        reconcileRegistry: vi
          .fn()
          .mockResolvedValue({ checked: 2, matched: 2, mismatched: 0, fixed: 0, errors: 0 }),
      }));
    });
    expect(ok.exitCode).toBe(0);

    // --vouchers only with open mismatches -> exit 2.
    const drift = await runScript(
      '../scripts/reconcile.ts',
      ['--vouchers', '--sample', '10'],
      () => {
        vi.doMock('../db.js', () => ({
          disconnect: vi.fn().mockResolvedValue(undefined),
          prisma: { reconcileMismatch: { count: vi.fn().mockResolvedValue(2) } },
        }));
        vi.doMock('../stellar/reconcile.js', () => ({
          readVoucherFromChain: vi.fn(),
          readVoucherOptionsFromChain: vi.fn(),
          reconcile: vi.fn().mockResolvedValue({ checked: 5, matched: 3 }),
        }));
        vi.doMock('../stellar/reconcile-registry.js', () => ({
          reconcileRegistry: vi.fn(),
        }));
      },
    );
    expect(drift.exitCode).toBe(2);

    // --providers --repair with errors -> exit 2.
    const provErr = await runScript('../scripts/reconcile.ts', ['--providers', '--repair'], () => {
      vi.doMock('../db.js', () => ({
        disconnect: vi.fn().mockResolvedValue(undefined),
        prisma: { reconcileMismatch: { count: vi.fn().mockResolvedValue(0) } },
      }));
      vi.doMock('../stellar/reconcile.js', () => ({
        readVoucherFromChain: vi.fn(),
        readVoucherOptionsFromChain: vi.fn(),
        reconcile: vi.fn(),
      }));
      vi.doMock('../stellar/reconcile-registry.js', () => ({
        reconcileRegistry: vi
          .fn()
          .mockResolvedValue({ checked: 1, matched: 0, mismatched: 0, fixed: 0, errors: 1 }),
      }));
    });
    expect(provErr.exitCode).toBe(2);

    // Unhandled error -> exit 1.
    const fail = await runScript('../scripts/reconcile.ts', ['--fix'], () => {
      vi.doMock('../db.js', () => ({
        disconnect: vi.fn().mockResolvedValue(undefined),
        prisma: { reconcileMismatch: { count: vi.fn() } },
      }));
      vi.doMock('../stellar/reconcile.js', () => ({
        readVoucherFromChain: vi.fn(),
        readVoucherOptionsFromChain: vi.fn(),
        reconcile: vi.fn().mockRejectedValue(new Error('rpc error')),
      }));
      vi.doMock('../stellar/reconcile-registry.js', () => ({
        reconcileRegistry: vi.fn(),
      }));
    });
    expect(fail.exitCode).toBe(1);
  });

  it('retry-failed, failed-list and failed-show scripts handle success, missing and error cases', async () => {
    // retry-failed bad args -> exit 1.
    const badRetry = await runScript('../scripts/retry-failed.ts', ['--bad'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn() }));
      vi.doMock('../stellar/failed.js', () => ({ retryFailed: vi.fn() }));
      vi.doMock('../stellar/indexer.js', () => ({ Indexer: class {} }));
    });
    expect(badRetry.exitCode).toBe(1);

    // retry-failed remaining 0 -> exit 0; remaining > 0 with --id -> exit 2.
    const okRetry = await runScript('../scripts/retry-failed.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({
        retryFailed: vi.fn(async (apply: (e: unknown) => Promise<void>) => {
          await apply({ id: 'e1' });
          return { retried: 1, recovered: 1, remaining: 0 };
        }),
      }));
      vi.doMock('../stellar/indexer.js', () => ({
        Indexer: class {
          applyEvent = vi.fn().mockResolvedValue(undefined);
        },
      }));
    });
    expect(okRetry.exitCode).toBe(0);

    const partialRetry = await runScript('../scripts/retry-failed.ts', ['--id', 'evt-1'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({
        retryFailed: vi.fn().mockResolvedValue({ retried: 1, recovered: 0, remaining: 1 }),
      }));
      vi.doMock('../stellar/indexer.js', () => ({ Indexer: class {} }));
    });
    expect(partialRetry.exitCode).toBe(2);

    // failed-list success and failure.
    const listOk = await runScript('../scripts/failed-list.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({ listFailed: vi.fn().mockResolvedValue([]) }));
    });
    expect(listOk.exitCodeProp).toBeUndefined();

    const listErr = await runScript('../scripts/failed-list.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({
        listFailed: vi.fn().mockRejectedValue(new Error('db err')),
      }));
    });
    expect(listErr.exitCodeProp).toBe(1);

    // failed-show: missing arg -> 2, not found -> 1, found -> ok, throws -> 1.
    const showUsage = await runScript('../scripts/failed-show.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({ showFailed: vi.fn() }));
    });
    expect(showUsage.exitCodeProp).toBe(2);

    const showMissing = await runScript('../scripts/failed-show.ts', ['missing'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({ showFailed: vi.fn().mockResolvedValue(null) }));
    });
    expect(showMissing.exitCodeProp).toBe(1);

    const showOk = await runScript('../scripts/failed-show.ts', ['evt-1'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({
        showFailed: vi.fn().mockResolvedValue({ id: 'evt-1' }),
      }));
    });
    expect(showOk.exitCodeProp).toBeUndefined();

    const showErr = await runScript('../scripts/failed-show.ts', ['evt-1'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../stellar/failed.js', () => ({
        showFailed: vi.fn().mockRejectedValue(new Error('boom')),
      }));
    });
    expect(showErr.exitCodeProp).toBe(1);
  });

  it('indexer-pause, indexer-resume, snapshot, integrity, retention, daily-stats and wait-for-database scripts run cleanly', async () => {
    // indexer-pause: missing state -> 1, existing -> ok.
    for (const script of ['../scripts/indexer-pause.ts', '../scripts/indexer-resume.ts']) {
      const missing = await runScript(script, [], () => {
        vi.doMock('../db.js', () => ({
          disconnect: vi.fn().mockResolvedValue(undefined),
          prisma: { indexerState: { findUnique: vi.fn().mockResolvedValue(null) } },
        }));
        vi.doMock('../lib/metrics.js', () => ({ recordIndexerPaused: vi.fn() }));
      });
      expect(missing.exitCodeProp).toBe(1);

      const ok = await runScript(script, [], () => {
        vi.doMock('../db.js', () => ({
          disconnect: vi.fn().mockResolvedValue(undefined),
          prisma: {
            indexerState: {
              findUnique: vi.fn().mockResolvedValue({ id: 1, lastLedger: 42 }),
              update: vi.fn().mockResolvedValue({}),
            },
          },
        }));
        vi.doMock('../lib/metrics.js', () => ({ recordIndexerPaused: vi.fn() }));
      });
      expect(ok.exitCodeProp).toBeUndefined();
    }

    // snapshot-export: cursor present, cursor null, error.
    const expOk = await runScript('../scripts/snapshot-export.ts', ['--out', 'out.gz'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/snapshot.js', () => ({
        writeSnapshot: vi
          .fn()
          .mockResolvedValue({ tables: { provider: [{}] }, cursor: { lastLedger: 55 } }),
      }));
    });
    expect(expOk.exitCodeProp).toBeUndefined();

    const expNoCursor = await runScript('../scripts/snapshot-export.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/snapshot.js', () => ({
        writeSnapshot: vi.fn().mockResolvedValue({ tables: {}, cursor: null }),
      }));
    });
    expect(expNoCursor.exitCodeProp).toBeUndefined();

    const expErr = await runScript('../scripts/snapshot-export.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/snapshot.js', () => ({
        writeSnapshot: vi.fn().mockRejectedValue(new Error('disk full')),
      }));
    });
    expect(expErr.exitCodeProp).toBe(1);

    // snapshot-import: ok and error.
    const impOk = await runScript('../scripts/snapshot-import.ts', ['--file', 'in.gz'], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/snapshot.js', () => ({
        readSnapshot: vi.fn().mockResolvedValue({ version: 1 }),
        importSnapshot: vi.fn().mockResolvedValue(undefined),
      }));
    });
    expect(impOk.exitCodeProp).toBeUndefined();

    const impErr = await runScript('../scripts/snapshot-import.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/snapshot.js', () => ({
        readSnapshot: vi.fn().mockRejectedValue(new Error('bad gz')),
        importSnapshot: vi.fn(),
      }));
    });
    expect(impErr.exitCodeProp).toBe(1);

    // verify-integrity: 0 orphans -> 0, >0 -> 2, error -> 1.
    const intOk = await runScript('../scripts/verify-integrity.ts', [], () => {
      vi.doMock('../db.js', () => ({
        disconnect: vi.fn().mockResolvedValue(undefined),
        prisma: {},
      }));
      vi.doMock('../lib/referential-integrity.js', () => ({
        verifyReferentialIntegrity: vi.fn().mockResolvedValue({ totalOrphans: 0 }),
      }));
    });
    expect(intOk.exitCode).toBe(0);

    const intOrphans = await runScript('../scripts/verify-integrity.ts', [], () => {
      vi.doMock('../db.js', () => ({
        disconnect: vi.fn().mockResolvedValue(undefined),
        prisma: {},
      }));
      vi.doMock('../lib/referential-integrity.js', () => ({
        verifyReferentialIntegrity: vi.fn().mockResolvedValue({ totalOrphans: 3 }),
      }));
    });
    expect(intOrphans.exitCode).toBe(2);

    const intErr = await runScript('../scripts/verify-integrity.ts', [], () => {
      vi.doMock('../db.js', () => ({
        disconnect: vi.fn().mockResolvedValue(undefined),
        prisma: {},
      }));
      vi.doMock('../lib/referential-integrity.js', () => ({
        verifyReferentialIntegrity: vi.fn().mockRejectedValue(new Error('fail')),
      }));
    });
    expect(intErr.exitCode).toBe(1);

    // cleanup-retention: ok and error.
    const retOk = await runScript('../scripts/cleanup-retention.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/retention.js', () => ({
        purgeExpiredOperationalData: vi.fn().mockResolvedValue({ pruned: 1 }),
        pruneContractEvents: vi.fn().mockResolvedValue({ pruned: 0 }),
      }));
    });
    expect(retOk.exitCode).toBeUndefined();

    const retErr = await runScript('../scripts/cleanup-retention.ts', [], () => {
      vi.doMock('../db.js', () => ({ disconnect: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock('../lib/retention.js', () => ({
        purgeExpiredOperationalData: vi.fn().mockRejectedValue(new Error('fail')),
        pruneContractEvents: vi.fn(),
      }));
    });
    expect(retErr.exitCode).toBe(1);

    // backfill-daily-stats: ok and error.
    const dsOk = await runScript('../scripts/backfill-daily-stats.ts', [], () => {
      vi.doMock('../db.js', () => ({
        prisma: { $disconnect: vi.fn().mockResolvedValue(undefined) },
      }));
      vi.doMock('../lib/daily-stats.js', () => ({
        backfillDailyStats: vi.fn().mockResolvedValue(5),
      }));
    });
    expect(dsOk.exitCode).toBeUndefined();

    const dsErr = await runScript('../scripts/backfill-daily-stats.ts', [], () => {
      vi.doMock('../db.js', () => ({
        prisma: { $disconnect: vi.fn().mockResolvedValue(undefined) },
      }));
      vi.doMock('../lib/daily-stats.js', () => ({
        backfillDailyStats: vi.fn().mockRejectedValue(new Error('fail')),
      }));
    });
    expect(dsErr.exitCode).toBe(1);

    // wait-for-database: ok and error.
    const wOk = await runScript('../scripts/wait-for-database.ts', [], () => {
      vi.doMock('../db.js', () => ({
        waitForDatabase: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
      }));
    });
    expect(wOk.exitCode).toBeUndefined();

    const wErr = await runScript('../scripts/wait-for-database.ts', [], () => {
      vi.doMock('../db.js', () => ({
        waitForDatabase: vi.fn().mockRejectedValue(new Error('timeout')),
        disconnect: vi.fn().mockResolvedValue(undefined),
      }));
    });
    expect(wErr.exitCode).toBe(1);
  });
});
