import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeToScVal } from '@stellar/stellar-sdk';

import { prisma } from '../db.js';
import { server } from '../stellar/client.js';
import {
  reconcileRegistry,
  registryReader,
  type RegistryReader,
} from '../stellar/reconcile-registry.js';

const ADDRESS = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';

const read: RegistryReader = {
  provider: async () => ({ name: 'Chain Clinic', country: 'NG', status: 1 }),
  services: async () => [
    {
      code: 7,
      label: 'Consultation',
      price: 20000000000000000000n,
      active: true,
      available: false,
    },
  ],
  service: async () => null,
};

beforeEach(async () => {
  await prisma.reconcileMismatch.deleteMany();
  await prisma.service.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.provider.create({
    data: {
      address: ADDRESS,
      name: 'Stale Clinic',
      country: 'KE',
      status: 'Pending',
      registeredAt: new Date(0),
      services: {
        create: {
          id: `${ADDRESS}:7`,
          code: 7,
          label: 'Consultation',
          price: '100',
          active: true,
          available: true,
        },
      },
    },
  });
});

afterAll(async () => {
  await prisma.reconcileMismatch.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
});

describe('registry reconciliation', () => {
  it('reports provider, price and availability drift without changing the read model', async () => {
    const result = await reconcileRegistry({ read });
    expect(result.mismatched).toBe(2);
    expect(result.fixed).toBe(0);
    const mismatches = await prisma.reconcileMismatch.findMany();
    expect(mismatches.map((row) => row.kind).sort()).toEqual(['provider', 'service']);
    expect(mismatches.find((row) => row.kind === 'service')?.fields).toContain('"field":"price"');
    expect((await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } })).price).toBe(
      '100',
    );
  });

  it('repairs from the registry and clears mismatch records', async () => {
    const result = await reconcileRegistry({ read, fix: true });
    expect(result.fixed).toBe(2);
    expect(await prisma.reconcileMismatch.count()).toBe(0);
    expect((await prisma.provider.findUniqueOrThrow({ where: { address: ADDRESS } })).name).toBe(
      'Chain Clinic',
    );
    const service = await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } });
    expect(service.price).toBe('20000000000000000000');
    expect(service.available).toBe(false);
  });

  it('does not mistake an unreadable registry for a missing provider', async () => {
    const result = await reconcileRegistry({
      read: {
        ...read,
        provider: async () => {
          throw new Error('RPC offline');
        },
      },
      fix: true,
    });
    expect(result.errors).toBe(1);
    expect(result.fixed).toBe(0);
    expect(await prisma.reconcileMismatch.count()).toBe(0);
  });

  it('reads inactive services individually because get_services excludes them', async () => {
    const result = await reconcileRegistry({
      read: {
        ...read,
        services: async () => [],
        service: async () => ({
          code: 7,
          label: 'Consultation',
          price: 500n,
          active: false,
          available: false,
        }),
      },
      fix: true,
    });
    expect(result.fixed).toBe(2);
    expect((await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } })).active).toBe(
      false,
    );
  });

  it('handles matched rows, empty service lists, missing services and service read errors', async () => {
    // Provider with no services and matching chain state.
    const emptyAddr = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
    await prisma.provider.create({
      data: {
        address: emptyAddr,
        name: 'Chain Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(0),
      },
    });

    // When get_services returns empty and get_service returns null, count an error.
    const missingSvc = await reconcileRegistry({
      read: {
        provider: async () => ({ name: 'Chain Clinic', country: 'NG', status: 1 }),
        services: async () => [],
        service: async () => null,
      },
    });
    expect(missingSvc.matched).toBe(1);
    expect(missingSvc.errors).toBe(1);

    // When get_services throws, count errors for all of that provider's services.
    const failedBatch = await reconcileRegistry({
      read: {
        provider: async () => ({ name: 'Stale Clinic', country: 'KE', status: 0 }),
        services: async () => {
          throw new Error('rpc timeout');
        },
        service: async () => null,
      },
    });
    expect(failedBatch.errors).toBe(1);

    // When get_service throws individually, count an error.
    const failedSingle = await reconcileRegistry({
      read: {
        provider: async () => ({ name: 'Stale Clinic', country: 'KE', status: 0 }),
        services: async () => [],
        service: async () => {
          throw new Error('rpc failure');
        },
      },
    });
    expect(failedSingle.errors).toBe(1);

    // Matched service clears prior mismatches.
    const matchedAll = await reconcileRegistry({
      read: {
        provider: async (addr) =>
          addr === emptyAddr
            ? { name: 'Chain Clinic', country: 'NG', status: 1 }
            : { name: 'Stale Clinic', country: 'KE', status: 0 },
        services: async () => [
          {
            code: 7,
            label: 'Consultation',
            price: 100n,
            active: true,
            available: true,
          },
        ],
        service: async () => null,
      },
    });
    expect(matchedAll.matched).toBe(3);
    expect(matchedAll.mismatched).toBe(0);
  });

  it('default registryReader delegates provider, services and service reads to Soroban simulation', async () => {
    const { env } = await import('../env.js');
    const savedId = env.REGISTRY_CONTRACT_ID;
    (env as { REGISTRY_CONTRACT_ID: string }).REGISTRY_CONTRACT_ID =
      'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M';
    const spy = vi
      .spyOn(server, 'simulateTransaction')
      .mockResolvedValueOnce({
        result: { retval: nativeToScVal({ name: 'Chain Clinic', country: 'NG', status: 1 }) },
      } as never)
      .mockResolvedValueOnce({
        result: {
          retval: nativeToScVal([
            { code: 7, label: 'Consultation', price: 100n, active: true, available: true },
          ]),
        },
      } as never)
      .mockResolvedValueOnce({
        result: {
          retval: nativeToScVal({
            code: 7,
            label: 'Consultation',
            price: 100n,
            active: false,
            available: false,
          }),
        },
      } as never);

    try {
      expect(await registryReader.provider(ADDRESS)).toMatchObject({ name: 'Chain Clinic' });
      expect(await registryReader.services(ADDRESS, [7])).toHaveLength(1);
      expect(await registryReader.service(ADDRESS, 7)).toMatchObject({ active: false });
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      (env as { REGISTRY_CONTRACT_ID: string }).REGISTRY_CONTRACT_ID = savedId;
      spy.mockRestore();
    }
  });
});
