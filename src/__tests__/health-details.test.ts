import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { webhookCircuit } from '../lib/webhooks.js';
import { server } from '../stellar/client.js';

let app: FastifyInstance;
let clientId = 0;

function nextIp(): string {
  clientId += 1;
  return `10.81.${(clientId >>> 8) & 255}.${clientId & 255}`;
}

async function getDetails(url = '/v1/health/details') {
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': nextIp() },
  });
  return { status: res.statusCode, headers: res.headers, body: res.json() };
}

async function seedCursor(
  overrides: Partial<{
    lastLedger: number;
    paused: boolean;
    gap: boolean;
    gapCursorLedger: number | null;
    gapOldestLedger: number | null;
  }> = {},
) {
  const data = {
    lastLedger: 1000,
    paused: false,
    gap: false,
    gapCursorLedger: null,
    gapOldestLedger: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    ...overrides,
  };
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, ...data },
    update: data,
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  await prisma.failedEvent.deleteMany();
  await prisma.reconcileMismatch.deleteMany();
  await prisma.webhookDelivery.deleteMany();
  await seedCursor();
  webhookCircuit.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  webhookCircuit.reset();
});

afterAll(async () => {
  await app.close();
});

describe('GET /health/details', () => {
  it('reports all four dependencies with status and timing when healthy', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);

    const { status, headers, body } = await getDetails('/v1/health/details');

    expect(status).toBe(200);
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['deprecation']).toBeUndefined();
    expect(body.status).toBe('ok');
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
    expect(body.durationMs).toBeGreaterThanOrEqual(0);

    expect(body.dependencies.database).toMatchObject({
      status: 'ok',
      failedEvents: 0,
      reconcileMismatches: 0,
      reconcile: 'ok',
      error: null,
    });
    expect(body.dependencies.database.durationMs).toBeGreaterThanOrEqual(0);

    expect(body.dependencies.rpc).toMatchObject({
      status: 'ok',
      activeEndpoint: 'http://localhost:8000/soroban/rpc',
      endpointsConfigured: server.allUrls.length,
      latestLedger: 1000,
      error: null,
    });
    expect(body.dependencies.rpc.durationMs).toBeGreaterThanOrEqual(0);

    expect(body.dependencies.webhooks).toMatchObject({
      status: 'ok',
      enabled: true,
      pending: 0,
      stale: 0,
      abandoned: 0,
      oldestPendingAgeSeconds: null,
      maxPendingAgeSeconds: env.READY_WEBHOOK_MAX_AGE_MS / 1000,
      breakers: [],
      error: null,
    });
    expect(body.dependencies.webhooks.durationMs).toBeGreaterThanOrEqual(0);

    expect(body.dependencies.indexer).toMatchObject({
      status: 'ok',
      state: 'ok',
      indexedLedger: 1000,
      latestLedger: 1000,
      lagLedgers: 0,
      maxLagLedgers: env.READY_MAX_LAG_LEDGERS,
      paused: false,
      gap: null,
      error: null,
    });
    expect(body.dependencies.indexer.durationMs).toBeGreaterThanOrEqual(0);
    expect(typeof body.dependencies.indexer.updatedAt).toBe('string');
  });

  it('serves the unversioned alias with deprecation and successor headers', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);

    const { status, headers, body } = await getDetails('/health/details');

    expect(status).toBe(200);
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['deprecation']).toBe('true');
    expect(headers['link']).toBe('</v1/health/details>; rel="successor-version"');
    expect(body.status).toBe('ok');
  });

  it('measures per-dependency probe timing independently', async () => {
    vi.spyOn(server, 'getLatestLedger').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { sequence: 1000 } as never;
    });

    const { status, body } = await getDetails();

    expect(status).toBe(200);
    expect(body.dependencies.rpc.durationMs).toBeGreaterThanOrEqual(20);
    expect(body.durationMs).toBeGreaterThanOrEqual(20);
    expect(body.dependencies.database.durationMs).toBeLessThan(body.dependencies.rpc.durationMs);
  });

  it('reports reconciliation drift without degrading overall status', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);
    await prisma.reconcileMismatch.create({
      data: {
        voucherId: '1',
        kind: 'field_mismatch',
        fields: JSON.stringify([{ field: 'status', db: 'Funded', chain: 'Settled' }]),
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });

    const { status, body } = await getDetails();

    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.dependencies.database).toMatchObject({
      status: 'ok',
      reconcile: 'drift',
      reconcileMismatches: 1,
      error: null,
    });
  });

  it('degrades when unresolved failed events exist', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);
    await prisma.failedEvent.create({
      data: {
        id: 'failed-detail-1',
        name: 'voucher_created',
        ledger: 1000,
        raw: '{}',
        error: 'projection failed',
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });

    const { status, body } = await getDetails();

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.database).toMatchObject({
      status: 'degraded',
      failedEvents: 1,
      error: 'failed_events',
    });
    expect(body.dependencies.rpc.status).toBe('ok');
  });

  it('degrades when the webhook queue has a stale backlog and redacts breaker secrets', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);
    const maxAgeSeconds = env.READY_WEBHOOK_MAX_AGE_MS / 1000;
    await prisma.webhookDelivery.create({
      data: {
        id: randomUUID(),
        url: 'https://clinic.example.test/webhooks?token=webhook-query-secret',
        event: 'voucher_settled',
        voucherId: '1',
        status: 'Settled',
        ledger: 1000,
        payload: '{}',
        nextAttemptAt: new Date(),
        createdAt: new Date(Date.now() - (maxAgeSeconds + 60) * 1000),
      },
    });
    webhookCircuit.recordFailure('https://clinic.example.test/webhooks?token=webhook-query-secret');

    const { status, body } = await getDetails();
    const serialized = JSON.stringify(body);

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.webhooks).toMatchObject({
      status: 'degraded',
      enabled: true,
      pending: 1,
      stale: 1,
      abandoned: 0,
      error: 'webhook_backlog',
    });
    expect(body.dependencies.webhooks.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(
      maxAgeSeconds,
    );
    expect(body.dependencies.webhooks.breakers).toEqual([
      {
        endpoint: 'https://clinic.example.test/webhooks',
        state: 'closed',
        consecutiveFailures: 1,
        openedAt: null,
      },
    ]);
    expect(serialized).not.toContain('webhook-query-secret');
    expect(serialized).not.toContain(env.WEBHOOK_SECRET);
  });

  it('degrades when indexer lag exceeds READY_MAX_LAG_LEDGERS', async () => {
    await seedCursor({ lastLedger: 1000 });
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({
      sequence: 1000 + env.READY_MAX_LAG_LEDGERS + 1,
    } as never);

    const { status, body } = await getDetails();

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.indexer).toMatchObject({
      status: 'degraded',
      state: 'lagging',
      indexedLedger: 1000,
      latestLedger: 1000 + env.READY_MAX_LAG_LEDGERS + 1,
      lagLedgers: env.READY_MAX_LAG_LEDGERS + 1,
      error: 'indexer_lagging',
    });
  });

  it('degrades when the indexer is paused', async () => {
    await seedCursor({ lastLedger: 1000, paused: true });
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);

    const { status, body } = await getDetails();

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.indexer).toMatchObject({
      status: 'degraded',
      state: 'paused',
      paused: true,
      error: 'indexer_paused',
    });
  });

  it('degrades when the indexer has a retention gap', async () => {
    await seedCursor({
      lastLedger: 50,
      gap: true,
      gapCursorLedger: 50,
      gapOldestLedger: 200,
    });
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);

    const { status, body } = await getDetails();

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.indexer).toMatchObject({
      status: 'degraded',
      state: 'gap',
      gap: {
        detected: true,
        cursorLedger: 50,
        oldestAvailable: 200,
      },
      error: 'indexer_gap',
    });
  });

  it('never leaks RPC credentials, query tokens, or raw transport errors when RPC fails', async () => {
    vi.spyOn(server, 'activeUrl', 'get').mockReturnValue(
      'https://rpc-user:rpc-super-secret@rpc.example.test/soroban/rpc?api_key=rpc-query-token',
    );
    vi.spyOn(server, 'getLatestLedger').mockRejectedValue(
      new Error(
        'fetch failed for https://rpc-user:rpc-super-secret@rpc.example.test/soroban/rpc?api_key=rpc-query-token',
      ),
    );

    const { status, body } = await getDetails();
    const serialized = JSON.stringify(body);

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.rpc).toMatchObject({
      status: 'error',
      activeEndpoint: 'https://rpc.example.test/soroban/rpc',
      latestLedger: null,
      error: 'rpc_unavailable',
    });
    expect(body.dependencies.database.status).toBe('ok');
    expect(body.dependencies.indexer).toMatchObject({
      status: 'degraded',
      state: 'unavailable',
      latestLedger: null,
      lagLedgers: null,
      error: 'rpc_unavailable',
    });
    expect(serialized).not.toContain('rpc-user');
    expect(serialized).not.toContain('rpc-super-secret');
    expect(serialized).not.toContain('rpc-query-token');
    expect(serialized).not.toContain(env.DATABASE_URL);
    expect(serialized).not.toContain(env.WEBHOOK_SECRET);
    expect(serialized).not.toContain(env.API_KEY_HASHES);
  });

  it('never leaks database credentials or raw driver errors when the database fails', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);
    vi.spyOn(prisma, '$queryRaw').mockRejectedValue(
      new Error('connect ECONNREFUSED postgresql://dbadmin:db-top-secret@db.internal:5432/prod'),
    );

    const { status, body } = await getDetails();
    const serialized = JSON.stringify(body);

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.database).toMatchObject({
      status: 'error',
      failedEvents: null,
      reconcileMismatches: null,
      reconcile: null,
      error: 'database_unavailable',
    });
    expect(body.dependencies.rpc.status).toBe('ok');
    expect(serialized).not.toContain('dbadmin');
    expect(serialized).not.toContain('db-top-secret');
    expect(serialized).not.toContain('postgresql://');
    expect(serialized).not.toContain('db.internal');
    expect(serialized).not.toContain(env.DATABASE_URL);
    expect(serialized).not.toContain(env.WEBHOOK_SECRET);
    expect(serialized).not.toContain(env.API_KEY_HASHES);
  });

  it('reports webhook and indexer database failures independently without leaking secrets', async () => {
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);
    vi.spyOn(prisma.webhookDelivery, 'count').mockRejectedValue(
      new Error('query failed postgresql://user:secret-wh@db.internal/prod'),
    );
    vi.spyOn(prisma.indexerState, 'findUnique').mockRejectedValue(
      new Error('query failed postgresql://user:secret-idx@db.internal/prod'),
    );

    const { status, body } = await getDetails();
    const serialized = JSON.stringify(body);

    expect(status).toBe(503);
    expect(body.status).toBe('degraded');
    expect(body.dependencies.database.status).toBe('ok');
    expect(body.dependencies.rpc.status).toBe('ok');
    expect(body.dependencies.webhooks).toMatchObject({
      status: 'error',
      enabled: true,
      pending: null,
      stale: null,
      abandoned: null,
      oldestPendingAgeSeconds: null,
      error: 'database_unavailable',
    });
    expect(body.dependencies.indexer).toMatchObject({
      status: 'error',
      state: 'unavailable',
      indexedLedger: null,
      latestLedger: 1000,
      lagLedgers: null,
      paused: null,
      gap: null,
      updatedAt: null,
      error: 'database_unavailable',
    });
    expect(serialized).not.toContain('secret-wh');
    expect(serialized).not.toContain('secret-idx');
  });

  it('handles a fresh database with no IndexerState cursor row yet', async () => {
    await prisma.indexerState.deleteMany();
    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);

    const { status, body } = await getDetails();

    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.dependencies.indexer).toMatchObject({
      status: 'ok',
      state: 'ok',
      indexedLedger: null,
      latestLedger: 1000,
      lagLedgers: null,
      paused: false,
      gap: null,
      updatedAt: null,
      error: null,
    });

    const indexerRes = await app.inject({
      method: 'GET',
      url: '/v1/indexer',
      headers: { 'x-forwarded-for': nextIp() },
    });
    expect(indexerRes.statusCode).toBe(200);
    expect(indexerRes.json()).toMatchObject({
      lastLedger: 0,
      latestLedger: 1000,
      lagLedgers: 1000,
      paused: false,
      gap: false,
      gapOldestLedger: null,
      updatedAt: null,
    });

    const readyRes = await app.inject({
      method: 'GET',
      url: '/v1/ready',
      headers: { 'x-forwarded-for': nextIp() },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().checks).toMatchObject({
      indexedLedger: null,
      lagLedgers: null,
      paused: false,
      indexer: 'ok',
    });
  });

  it('excludes reversed timestamps from funnel and dispute median calculations', async () => {
    const providerAddress = 'GHEALTHDETAILPROVIDER11111111111111111111111111111111111';
    const funder = 'GHEALTHDETAILFUNDER1111111111111111111111111111111111111';
    const now = new Date('2026-10-10T12:00:00Z');
    const earlier = new Date('2026-10-10T10:00:00Z');

    await prisma.receipt.deleteMany({ where: { providerAddress } });
    await prisma.voucher.deleteMany({ where: { providerAddress } });
    await prisma.provider.deleteMany({ where: { address: providerAddress } });

    await prisma.provider.create({
      data: {
        address: providerAddress,
        name: 'Reversed Clock Clinic',
        country: 'KE',
        status: 'Active',
        registeredAt: earlier,
      },
    });
    await prisma.voucher.createMany({
      data: [
        {
          id: 'hd-rev-1',
          seq: 900001n,
          funder,
          beneficiaryRef: 'a'.repeat(64),
          providerAddress,
          serviceCode: 101,
          amount: '1000',
          status: 'Disputed',
          createdAt: now,
          expiresAt: new Date('2026-11-10T12:00:00Z'),
          claimedAt: earlier,
          attestedAt: null,
          disputeReason: 1,
          disputeOutcome: 'Funder',
          disputeResolvedAt: earlier,
        },
        {
          id: 'hd-rev-2',
          seq: 900002n,
          funder,
          beneficiaryRef: 'b'.repeat(64),
          providerAddress,
          serviceCode: 101,
          amount: '1000',
          status: 'Settled',
          createdAt: earlier,
          expiresAt: new Date('2026-11-10T12:00:00Z'),
          claimedAt: now,
          attestedAt: earlier,
          disputeReason: 2,
          disputeOutcome: 'Provider',
          disputeResolvedAt: new Date('2026-10-10T16:00:00Z'),
        },
      ],
    });
    await prisma.receipt.create({
      data: {
        voucherId: 'hd-rev-2',
        beneficiaryRef: 'b'.repeat(64),
        providerAddress,
        serviceCode: 101,
        amount: '1000',
        settledAt: new Date('2026-10-10T08:00:00Z'),
      },
    });

    try {
      const funnelRes = await app.inject({
        method: 'GET',
        url: `/v1/stats/funnel?clinic=${providerAddress}`,
        headers: { 'x-forwarded-for': nextIp() },
      });
      expect(funnelRes.statusCode).toBe(200);
      expect(funnelRes.json().medianHours).toEqual({
        fundedToClaimed: 2,
        claimedToAttested: null,
        attestedToSettled: null,
      });

      const disputeRes = await app.inject({
        method: 'GET',
        url: '/v1/stats/disputes',
        headers: { 'x-forwarded-for': nextIp() },
      });
      expect(disputeRes.statusCode).toBe(200);
      expect(disputeRes.json().count).toBeGreaterThanOrEqual(2);
    } finally {
      await prisma.receipt.deleteMany({ where: { providerAddress } });
      await prisma.voucher.deleteMany({ where: { providerAddress } });
      await prisma.provider.deleteMany({ where: { address: providerAddress } });
    }
  });

  it('reports webhooks as disabled on /health/details and /ready when no endpoints are configured', async () => {
    const savedUrls = process.env.WEBHOOK_URLS;
    const savedEndpoints = process.env.WEBHOOK_ENDPOINTS;
    process.env.WEBHOOK_URLS = '';
    process.env.WEBHOOK_ENDPOINTS = '';
    vi.resetModules();

    let disabledApp: FastifyInstance | undefined;
    try {
      const [{ buildApp: buildDisabledApp }, { prisma: disabledPrisma }, { server: disabledRpc }] =
        await Promise.all([
          import('../app.js'),
          import('../db.js'),
          import('../stellar/client.js'),
        ]);
      disabledApp = await buildDisabledApp({ logger: false });
      await disabledApp.ready();

      vi.spyOn(disabledRpc, 'getLatestLedger').mockResolvedValue({ sequence: 1000 } as never);

      const okRes = await disabledApp.inject({ method: 'GET', url: '/v1/health/details' });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().dependencies.webhooks).toMatchObject({
        status: 'disabled',
        enabled: false,
        error: null,
      });

      const readyRes = await disabledApp.inject({ method: 'GET', url: '/v1/ready' });
      expect(readyRes.statusCode).toBe(200);
      expect(readyRes.json().checks.webhooks).toMatchObject({
        state: 'disabled',
        enabled: false,
      });

      vi.spyOn(disabledPrisma.webhookDelivery, 'count').mockRejectedValue(
        new Error('db unavailable'),
      );
      const errRes = await disabledApp.inject({ method: 'GET', url: '/v1/health/details' });
      expect(errRes.statusCode).toBe(200);
      expect(errRes.json().dependencies.webhooks).toMatchObject({
        status: 'disabled',
        enabled: false,
        pending: null,
        stale: null,
        abandoned: null,
        oldestPendingAgeSeconds: null,
        error: null,
      });
    } finally {
      if (disabledApp) await disabledApp.close();
      if (savedUrls === undefined) delete process.env.WEBHOOK_URLS;
      else process.env.WEBHOOK_URLS = savedUrls;
      if (savedEndpoints === undefined) delete process.env.WEBHOOK_ENDPOINTS;
      else process.env.WEBHOOK_ENDPOINTS = savedEndpoints;
      vi.resetModules();
    }
  });
});
