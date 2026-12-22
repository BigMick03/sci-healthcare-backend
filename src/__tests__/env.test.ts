import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  contractIdsForType,
  contractName,
  deploymentIndexForContract,
  env,
  MIN_WEBHOOK_SECRET_LENGTH,
  parseWebhookEndpoints,
  parseWebhookSecrets,
  schema,
} from '../env.js';

const SECRET = 'a-long-enough-webhook-secret';
const OTHER_SECRET = 'another-long-enough-secret';
const CLINIC = `G${'A'.repeat(55)}`;

const validBaseEnv = {
  DATABASE_URL: 'file:./dev.db',
  SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  REGISTRY_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M',
  VOUCHER_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M',
  RECEIPT_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M',
};

describe('INDEXER_PAGE_SIZE validation', () => {
  it('defaults to 200', () => {
    expect(schema.parse(validBaseEnv).INDEXER_PAGE_SIZE).toBe(200);
  });

  it.each([0, 1001, -1])('rejects out-of-range value %i', (value) => {
    expect(schema.safeParse({ ...validBaseEnv, INDEXER_PAGE_SIZE: value }).success).toBe(false);
  });

  it('accepts values from 1 through 1000', () => {
    expect(schema.parse({ ...validBaseEnv, INDEXER_PAGE_SIZE: 1 }).INDEXER_PAGE_SIZE).toBe(1);
    expect(schema.parse({ ...validBaseEnv, INDEXER_PAGE_SIZE: 1000 }).INDEXER_PAGE_SIZE).toBe(1000);
  });
});

describe('CORS_ORIGIN validation in env schema', () => {
  it('leaves scheduled reconciliation disabled unless a positive interval is configured', () => {
    expect(schema.parse(validBaseEnv).RECONCILE_INTERVAL_MS).toBeUndefined();
    expect(schema.safeParse({ ...validBaseEnv, RECONCILE_INTERVAL_MS: '0' }).success).toBe(false);
    expect(
      schema.parse({ ...validBaseEnv, RECONCILE_INTERVAL_MS: '60000' }).RECONCILE_INTERVAL_MS,
    ).toBe(60000);
  });

  it('rejects wildcard origin "*" when NODE_ENV is production', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'production',
      CORS_ORIGIN: '*',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.includes('CORS_ORIGIN'));
      expect(issue).toBeDefined();
      expect(issue?.message).toContain('Wildcard CORS origin "*" is not allowed in production');
    }
  });

  it('rejects wildcard in comma-separated origins when NODE_ENV is production', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://app.sci.care, *',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.includes('CORS_ORIGIN'));
      expect(issue).toBeDefined();
    }
  });

  it('rejects non-http(s) origins in production', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'production',
      CORS_ORIGIN: 'ftp://files.sci.care',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid URL strings in production', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'production',
      CORS_ORIGIN: 'not-a-url',
    });
    expect(result.success).toBe(false);
  });

  it('accepts valid http and https URLs in production', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://app.sci.care, https://admin.sci.care',
    });
    expect(result.success).toBe(true);
  });

  it('allows wildcard origin "*" in development', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'development',
      CORS_ORIGIN: '*',
    });
    expect(result.success).toBe(true);
  });

  it('allows http localhost in development', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'development',
      CORS_ORIGIN: 'http://localhost:3000',
    });
    expect(result.success).toBe(true);
  });

  it('rejects invalid non-wildcard URLs even in development', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      NODE_ENV: 'development',
      CORS_ORIGIN: 'invalid-origin-string',
    });
    expect(result.success).toBe(false);
  });

  it('accepts hashed API keys and rejects excessive rotation entries', () => {
    const hash = (key: string) => createHash('sha256').update(key).digest('hex');
    expect(
      schema.safeParse({
        ...validBaseEnv,
        API_KEY_HASHES: `clinic:${hash('old')},clinic:${hash('new')}`,
      }).success,
    ).toBe(true);

    const invalid = schema.safeParse({
      ...validBaseEnv,
      API_KEY_HASHES: `clinic:${hash('one')},clinic:${hash('two')},clinic:${hash('three')}`,
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues.some((issue) => issue.path.includes('API_KEY_HASHES'))).toBe(
        true,
      );
    }
  });
});

describe('webhook secret rotation (#262)', () => {
  it('keeps the configured order and drops blanks and duplicates', () => {
    expect(parseWebhookSecrets('newest, older,, new ', 'older', ' legacy ')).toEqual([
      'newest',
      'older',
      'new',
      'legacy',
    ]);
  });

  it('accepts WEBHOOK_SECRETS alongside the legacy WEBHOOK_SECRET', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      WEBHOOK_URLS: 'https://clinic.example/hooks',
      WEBHOOK_SECRETS: `${SECRET},${OTHER_SECRET}`,
      WEBHOOK_SECRET: 'a-legacy-webhook-secret',
    });
    expect(result.success).toBe(true);
  });

  it('refuses a short key when an endpoint is configured', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      WEBHOOK_URLS: 'https://clinic.example/hooks',
      WEBHOOK_SECRETS: 'short',
    });
    expect(result.success).toBe(false);
  });

  it('refuses an endpoint with no key at all', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      WEBHOOK_URLS: 'https://clinic.example/hooks',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message).join('\n')).toContain('WEBHOOK_SECRETS');
    }
  });
});

describe('WEBHOOK_ENDPOINTS parsing (#263)', () => {
  const parse = (json: string) => parseWebhookEndpoints(json, [SECRET]);

  it('parses per-endpoint secrets, event filters and a clinic filter', () => {
    const endpoints = parse(
      JSON.stringify([
        {
          url: 'https://clinic-a.example/hooks',
          secret: OTHER_SECRET,
          events: ['voucher_settled'],
          provider: CLINIC,
        },
        { url: 'https://all.example/hooks' },
      ]),
    );

    expect(endpoints).toEqual([
      {
        url: 'https://clinic-a.example/hooks',
        secrets: [OTHER_SECRET],
        events: ['voucher_settled'],
        provider: CLINIC,
      },
      {
        url: 'https://all.example/hooks',
        secrets: [SECRET],
        events: null,
        provider: null,
      },
    ]);
  });

  it('returns an empty list for a blank setting', () => {
    expect(parse('   ')).toEqual([]);
  });

  it('fails with the offending property for malformed JSON and unknown keys', () => {
    expect(() => parse('{not json')).toThrow(/Invalid WEBHOOK_ENDPOINTS JSON/);
    expect(() =>
      parse(JSON.stringify([{ url: 'https://x.example', event: ['voucher_settled'] }])),
    ).toThrow(/Unrecognized key: "event"/);
    expect(() => parse(JSON.stringify({ url: 'https://x.example' }))).toThrow(/expected array/i);
  });

  it('rejects a bad URL, a duplicate URL, a bad provider and a missing secret', () => {
    expect(() => parse(JSON.stringify([{ url: 'not-a-url' }]))).toThrow(/not a valid URL/);
    expect(() => parse(JSON.stringify([{ url: 'ftp://x.example' }]))).toThrow(/not http\(s\)/);
    expect(() =>
      parse(JSON.stringify([{ url: 'https://x.example' }, { url: 'https://x.example' }])),
    ).toThrow(/duplicate url/);
    expect(() => parse(JSON.stringify([{ url: 'https://x.example', provider: 'Gshort' }]))).toThrow(
      /56-character address/,
    );
    expect(() => parseWebhookEndpoints(JSON.stringify([{ url: 'https://x.example' }]), [])).toThrow(
      /has no secret/,
    );
    expect(() => parse(JSON.stringify([{ url: 'https://x.example', secret: 'short' }]))).toThrow(
      new RegExp(String(MIN_WEBHOOK_SECRET_LENGTH)),
    );
  });

  it('fails the environment at startup, naming the variable', () => {
    const result = schema.safeParse({ ...validBaseEnv, WEBHOOK_ENDPOINTS: '[{"url":' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes('WEBHOOK_ENDPOINTS'))).toBe(true);
    }
  });

  it('lets WEBHOOK_ENDPOINTS replace the flat URL list', () => {
    const result = schema.safeParse({
      ...validBaseEnv,
      WEBHOOK_URLS: 'https://flat.example/hooks',
      WEBHOOK_ENDPOINTS: JSON.stringify([{ url: 'https://per-endpoint.example/hooks' }]),
      WEBHOOK_SECRET: SECRET,
    });
    expect(result.success).toBe(true);
  });

  it('rejects invalid URLs in WEBHOOK_URLS and treats blank optional ids as unset', () => {
    const invalid = schema.safeParse({
      ...validBaseEnv,
      WEBHOOK_URLS: 'ftp://not-http.example/hooks',
      WEBHOOK_SECRET: SECRET,
    });
    expect(invalid.success).toBe(false);

    const blankOptional = schema.parse({
      ...validBaseEnv,
      USDC_CONTRACT_ID: '   ',
      FAUCET_CONTRACT_ID: '',
      INDEXER_ARCHIVE_RPC_URL: '  ',
      RECONCILE_INTERVAL_MS: '',
    });
    expect(blankOptional.USDC_CONTRACT_ID).toBeUndefined();
    expect(blankOptional.FAUCET_CONTRACT_ID).toBeUndefined();
    expect(blankOptional.INDEXER_ARCHIVE_RPC_URL).toBeUndefined();
    expect(blankOptional.RECONCILE_INTERVAL_MS).toBeUndefined();
  });
});

describe('deployment helpers and env module loading', () => {
  it('resolves contract names, deployment indices and contract ids by type', () => {
    expect(contractName(env.REGISTRY_CONTRACT_ID)).toBe('registry');
    expect(contractName(env.VOUCHER_CONTRACT_ID)).toBe('voucher');
    expect(contractName(env.RECEIPT_CONTRACT_ID)).toBe('receipt');
    expect(contractName('C'.repeat(56))).toBe('unknown');

    expect(deploymentIndexForContract(env.REGISTRY_CONTRACT_ID)).toBeTypeOf('number');
    expect(deploymentIndexForContract('C'.repeat(56))).toBeUndefined();

    expect(contractIdsForType('registry')).toContain(env.REGISTRY_CONTRACT_ID);
    expect(contractIdsForType('voucher')).toContain(env.VOUCHER_CONTRACT_ID);
    expect(contractIdsForType('receipt')).toContain(env.RECEIPT_CONTRACT_ID);
  });

  it('parses historical DEPLOYMENTS and fails loudly on malformed env at module load', async () => {
    const saved = { ...process.env };
    const histRegistry = 'CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const histVoucher = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

    try {
      process.env.DEPLOYMENTS = JSON.stringify([
        { type: 'registry', contractId: histRegistry, fromLedger: 1, toLedger: 500 },
        { type: 'voucher', contractId: histVoucher, fromLedger: 10 },
      ]);
      process.env.FAUCET_CONTRACT_ID = 'CDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
      process.env.WEBHOOK_ENDPOINTS = JSON.stringify([
        { url: 'https://override.example/hooks', secret: SECRET },
      ]);
      vi.resetModules();
      const loaded = await import('../env.js');
      expect(loaded.contractIdsForType('registry')).toContain(histRegistry);
      expect(loaded.contractIdsForType('voucher')).toContain(histVoucher);
      expect(loaded.INDEXED_CONTRACTS).toContain(histRegistry);
      expect(loaded.INDEXED_CONTRACTS).toContain(process.env.FAUCET_CONTRACT_ID);
      expect(loaded.WEBHOOK_URLS).toEqual(['https://override.example/hooks']);

      // Invalid DEPLOYMENTS JSON fails load.
      process.env.DEPLOYMENTS = '{not-json';
      vi.resetModules();
      await expect(import('../env.js')).rejects.toThrow(/Invalid DEPLOYMENTS JSON/);

      // Mismatched network passphrase fails load.
      delete process.env.DEPLOYMENTS;
      process.env.NETWORK_PASSPHRASE = 'Wrong Passphrase';
      vi.resetModules();
      await expect(import('../env.js')).rejects.toThrow(/NETWORK_PASSPHRASE mismatch/);

      // Missing RPC URL fails load.
      process.env.NETWORK_PASSPHRASE = saved.NETWORK_PASSPHRASE!;
      delete process.env.SOROBAN_RPC_URL;
      delete process.env.SOROBAN_RPC_URLS;
      vi.resetModules();
      await expect(import('../env.js')).rejects.toThrow(/No Soroban RPC endpoint configured/);

      // Invalid schema (empty DATABASE_URL) fails load.
      process.env.SOROBAN_RPC_URL = saved.SOROBAN_RPC_URL!;
      process.env.DATABASE_URL = '';
      vi.resetModules();
      await expect(import('../env.js')).rejects.toThrow(/Invalid environment configuration/);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
      vi.resetModules();
    }
  });
});
