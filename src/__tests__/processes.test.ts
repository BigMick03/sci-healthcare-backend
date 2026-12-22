import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { start as startApi } from '../api.js';
import { prisma } from '../db.js';
import { start as startWorker } from '../worker.js';

import { expectHealthBody } from './health-body.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('separate API and indexer processes', () => {
  it('serves the API on its own, with no indexer running', async () => {
    const app = await startApi({ port: 0, host: '127.0.0.1' });
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expectHealthBody(res.json());
    } finally {
      await app.close();
    }
  });

  it('starts and stops the indexer on its own, with no API', async () => {
    await prisma.indexerState.upsert({
      where: { id: 1 },
      create: { id: 1, lastLedger: 100 },
      update: { lastLedger: 100, leaseOwner: null, leaseExpiresAt: null },
    });
    const info = vi.fn();
    const log = {
      info,
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as FastifyBaseLogger;

    const indexer = await startWorker({ logger: log });
    try {
      expect(info).toHaveBeenCalledWith({ network: 'testnet' }, 'sci-healthcare indexer running');
    } finally {
      await indexer.stop();
    }
  });

  it('combined entry point starts API, indexer and webhooks and shuts down cleanly on SIGTERM', async () => {
    const handlers = new Map<string, () => void>();
    const onceSpy = vi.spyOn(process, 'once').mockImplementation(((
      event: string,
      fn: () => void,
    ) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    const exitCodes: number[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);

    const appClose = vi.fn().mockResolvedValue(undefined);
    const appListen = vi.fn().mockResolvedValue('http://127.0.0.1:0');
    const indexerStart = vi.fn().mockResolvedValue(undefined);
    const indexerStop = vi.fn().mockResolvedValue(undefined);
    const webhooksStart = vi.fn();
    const webhooksStop = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn().mockResolvedValue(undefined);

    vi.resetModules();
    vi.doMock('../db.js', () => ({
      waitForDatabase: vi.fn().mockResolvedValue(undefined),
      disconnect,
    }));
    vi.doMock('../tracing.js', () => ({ startTracingIfConfigured: vi.fn() }));
    vi.doMock('../app.js', () => ({
      buildApp: vi.fn().mockResolvedValue({
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        listen: appListen,
        close: appClose,
      }),
    }));
    vi.doMock('../stellar/indexer.js', () => ({
      Indexer: class {
        start = indexerStart;
        stop = indexerStop;
      },
    }));
    vi.doMock('../lib/webhooks.js', () => ({
      WebhookDispatcher: class {
        start = webhooksStart;
        stop = webhooksStop;
      },
    }));

    try {
      await import('../index.js');
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(appListen).toHaveBeenCalledTimes(1);
      expect(indexerStart).toHaveBeenCalledTimes(1);
      expect(webhooksStart).toHaveBeenCalledTimes(1);

      const sigterm = handlers.get('SIGTERM');
      expect(sigterm).toBeDefined();
      sigterm!();
      // A second signal while shutting down is ignored.
      sigterm!();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(webhooksStop).toHaveBeenCalledTimes(1);
      expect(indexerStop).toHaveBeenCalledTimes(1);
      expect(appClose).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(exitCodes).toEqual([0]);
    } finally {
      onceSpy.mockRestore();
      exitSpy.mockRestore();
      vi.doUnmock('../db.js');
      vi.doUnmock('../tracing.js');
      vi.doUnmock('../app.js');
      vi.doUnmock('../stellar/indexer.js');
      vi.doUnmock('../lib/webhooks.js');
      vi.resetModules();
    }
  });
});
