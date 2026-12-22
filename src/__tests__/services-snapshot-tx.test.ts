import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { topFundedServices } from '../lib/services.js';
import {
  exportSnapshot,
  importSnapshot,
  SNAPSHOT_TABLES,
  SNAPSHOT_VERSION,
  type Snapshot,
} from '../lib/snapshot.js';

const CLINIC = 'GSERVICETOPCLINIC111111111111111111111111111111111111111';

function emptySnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const tables = Object.fromEntries(
    SNAPSHOT_TABLES.map((t) => [t, []]),
  ) as unknown as Snapshot['tables'];
  return {
    version: SNAPSHOT_VERSION,
    exportedAt: new Date().toISOString(),
    tables,
    cursor: null,
    ...overrides,
  };
}

describe('topFundedServices', () => {
  beforeEach(async () => {
    await prisma.service.deleteMany({ where: { providerAddress: CLINIC } });
    await prisma.provider.deleteMany({ where: { address: CLINIC } });
    await prisma.provider.create({
      data: {
        address: CLINIC,
        name: 'Top Services Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(0),
        services: {
          create: {
            id: `${CLINIC}:101`,
            code: 101,
            label: 'Antenatal visit',
            price: '1000',
          },
        },
      },
    });
  });

  afterAll(async () => {
    await prisma.service.deleteMany({ where: { providerAddress: CLINIC } });
    await prisma.provider.deleteMany({ where: { address: CLINIC } });
  });

  it('aggregates counts and values per service, resolves labels and enforces limit', async () => {
    const top = await topFundedServices(
      [
        { providerAddress: CLINIC, serviceCode: 101, value: 100 },
        { providerAddress: CLINIC, serviceCode: 101, value: 250 },
        { providerAddress: CLINIC, serviceCode: 202, value: 500 },
        { providerAddress: CLINIC, serviceCode: 303, value: 50 },
      ],
      2,
    );

    expect(top).toEqual([
      {
        id: `${CLINIC}:202`,
        providerAddress: CLINIC,
        serviceCode: 202,
        label: null,
        count: 1,
        value: 500,
      },
      {
        id: `${CLINIC}:101`,
        providerAddress: CLINIC,
        serviceCode: 101,
        label: 'Antenatal visit',
        count: 2,
        value: 350,
      },
    ]);
  });
});

describe('snapshot validation and empty cursor handling', () => {
  it('exports null cursor when IndexerState is absent', async () => {
    await prisma.indexerState.deleteMany();
    const snapshot = await exportSnapshot();
    expect(snapshot.cursor).toBeNull();
  });

  it('rejects malformed snapshots before modifying the database', async () => {
    await expect(importSnapshot(null as unknown as Snapshot)).rejects.toThrow(
      /must be a JSON object/,
    );
    await expect(importSnapshot(emptySnapshot({ version: 99 }))).rejects.toThrow(
      /Unsupported snapshot version/,
    );
    await expect(
      importSnapshot({ version: SNAPSHOT_VERSION, exportedAt: '' } as unknown as Snapshot),
    ).rejects.toThrow(/missing its tables/);

    const missingTable = emptySnapshot();
    delete (missingTable.tables as Record<string, unknown>).voucher;
    await expect(importSnapshot(missingTable)).rejects.toThrow(
      /Snapshot table is missing: voucher/,
    );

    const badCursor = emptySnapshot({ cursor: { id: 1, lastLedger: 99 } });
    await expect(importSnapshot(badCursor)).rejects.toThrow(/cursor does not match/);

    // Invalid row inside a table.
    const invalidRow = emptySnapshot();
    invalidRow.tables.deployment = ['not-an-object'];
    const emptyFakeDb = {
      $transaction: async (fn: (tx: unknown) => Promise<void>) => fn(emptyFakeDb),
      ...Object.fromEntries(
        SNAPSHOT_TABLES.map((t) => [
          t,
          {
            count: async () => 0,
            createMany: async () => ({}),
          },
        ]),
      ),
    };
    await expect(importSnapshot(invalidRow, emptyFakeDb as never)).rejects.toThrow(
      /Invalid row in snapshot table deployment/,
    );

    // Non-empty database refuses import.
    const nonEmptyDb = {
      $transaction: async (fn: (tx: unknown) => Promise<void>) => fn(nonEmptyDb),
      ...Object.fromEntries(
        SNAPSHOT_TABLES.map((t) => [
          t,
          {
            count: async () => (t === 'provider' ? 1 : 0),
            createMany: async () => ({}),
          },
        ]),
      ),
    };
    await expect(importSnapshot(emptySnapshot(), nonEmptyDb as never)).rejects.toThrow(
      /requires an empty database; provider is not empty/,
    );
  });
});

describe('GET /transactions/:hash/events edge cases', () => {
  let app: FastifyInstance;
  const txHash = 'a'.repeat(64);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await prisma.contractEvent.deleteMany({ where: { txHash } });
    await app.close();
  });

  it('returns null data when a stored contract event contains invalid JSON', async () => {
    await prisma.contractEvent.deleteMany({ where: { txHash } });
    await prisma.contractEvent.create({
      data: {
        id: 'tx-bad-json-1',
        contract: 'registry',
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M',
        name: 'provider_registered',
        ledger: 123,
        txHash,
        closedAt: new Date('2026-10-01T00:00:00Z'),
        data: '{not-valid-json',
      },
    });

    const res = await app.inject({ method: 'GET', url: `/v1/transactions/${txHash}/events` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      txHash,
      total: 1,
      events: [{ id: 'tx-bad-json-1', data: null }],
    });
  });
});
