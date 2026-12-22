import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

import { env } from './env.js';
import {
  CACHE_CONTROL,
  cacheEtag,
  cachePolicy,
  lastIndexedLedger,
  matchesEtag,
  NO_STORE,
} from './lib/cache.js';
import { errorEnvelope, MAINTENANCE_RETRY_AFTER_SECONDS } from './lib/errors.js';
import { errorMessage, negotiateLanguage } from './lib/i18n.js';
import { allowedMethods, routePatterns, type RoutePattern } from './lib/method-allowed.js';
import { apiKeyIdForHeader, parseApiKeyHashes } from './lib/api-keys.js';
import { redactBeneficiaryRef } from './lib/log-redaction.js';
import { apiKeyRequests, httpDuration, httpRequests, registry } from './lib/metrics.js';
import { openapiDocsTransform } from './lib/openapi.js';
import { providerMetadataJsonSchema } from './lib/provider-metadata.js';
import { APP_VERSION } from './lib/version.js';
import { attesterRoutes } from './routes/attesters.js';
import { feedRoutes } from './routes/feed.js';
import { governanceRoutes } from './routes/governance.js';
import { healthRoutes } from './routes/health.js';
import { providerRoutes } from './routes/providers.js';
import { receiptRoutes } from './routes/receipts.js';
import { serviceRoutes } from './routes/services.js';
import { sponsorRoutes } from './routes/sponsors.js';
import { streamRoutes } from './routes/stream.js';
import { transactionRoutes } from './routes/transactions.js';
import { voucherRoutes } from './routes/vouchers/index.js';
import { DEFAULT_RATE_LIMIT } from './lib/rate-limits.js';

/** Update annually — the test fails when this date is less than 30 days away. */
export const SECURITY_TXT_EXPIRES = '2027-11-23T00:00:00.000Z';

/**
 * Request ids are opaque, bounded and safe to put in a log line. Anything
 * else in the header is ignored and replaced, so a caller cannot inject
 * control characters into logs or make them unbounded.
 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function genReqId(req: IncomingMessage): string {
  const header = req.headers['x-request-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : randomUUID();
}

/**
 * Paths whose 2xx responses are pure probe traffic (#224).
 *
 * Exact matches, with the query string removed: `/health?verbose=1` is still a
 * probe, while `/health/extra` is not. `/metrics` is registered at the root
 * only, but `/v1/metrics` is listed so a future alias cannot silently become
 * noisy.
 */
const QUIET_PROBE_PATHS = new Set([
  '/health',
  '/v1/health',
  '/health/details',
  '/v1/health/details',
  '/ready',
  '/v1/ready',
  '/metrics',
  '/v1/metrics',
]);

function isQuietProbePath(request: FastifyRequest): boolean {
  const path = request.raw.url?.split('?')[0]?.split('#')[0] ?? '';
  return QUIET_PROBE_PATHS.has(path);
}

/**
 * Suppresses the two request lines for a *successful* probe, without hiding a
 * failure (#224).
 *
 * Fastify's `disableRequestLogging` is evaluated on the incoming request,
 * before the status code exists, and route-level `logLevel: 'silent'` would
 * also hide a 503 from `/ready`. Both are unacceptable: a failed probe is the
 * one we need in the log. So the incoming line is withheld for probe paths and
 * replayed from `requestCompleted` only when the response was not 2xx. Every
 * other request keeps Fastify's default two lines, including the custom
 * serializer below.
 */
class QuietProbeLogController extends LogController {
  override incomingRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    if (isQuietProbePath(request)) return;
    super.incomingRequest(request, reply, metadata);
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    if (!isQuietProbePath(request)) {
      super.requestCompleted(error, request, reply, metadata);
      return;
    }
    if (!error && reply.statusCode >= 200 && reply.statusCode < 300) return;

    super.incomingRequest(request, reply, metadata);
    super.requestCompleted(error, request, reply, metadata);
  }
}

export type BuildAppOptions = {
  logger?: FastifyServerOptions['logger'];
  maintenanceMode?: boolean;
};

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyId: string | null;
  }
}

/**
 * The request half of a log line (`incoming request`, `request completed`)
 * is serialized here instead of by Fastify's default, so the `beneficiaryRef`
 * query parameter is masked before it reaches the log (#55). The shape is
 * deliberately the same fields the default serializer emits, with only the
 * URL run through `redactBeneficiaryRef`. Error logs carry `{ err }` only —
 * validation messages name the failing parameter but never echo its value.
 */
function serializeRequestForLog(req: FastifyRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: redactBeneficiaryRef(req.url),
    version: req.headers['accept-version'],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket.remotePort,
  };
}

type LoggerOption = NonNullable<FastifyServerOptions['logger']>;

function withRedactedLogging(logger: FastifyServerOptions['logger']): LoggerOption | false {
  if (!logger) return false;
  // A ready-made logger instance is the caller's; only the plain options
  // object can be extended with our request serializer.
  if (typeof logger !== 'object' || !('level' in logger)) return logger;
  const options = logger as { serializers?: Record<string, (value: unknown) => unknown> } & object;
  return {
    ...options,
    serializers: { ...options.serializers, req: serializeRequestForLog },
  };
}

async function registerRoutes(scope: FastifyInstance): Promise<void> {
  await scope.register(healthRoutes);
  await scope.register(providerRoutes);
  await scope.register(serviceRoutes);
  await scope.register(voucherRoutes);
  await scope.register(transactionRoutes);
  await scope.register(receiptRoutes);
  await scope.register(feedRoutes);
  await scope.register(governanceRoutes);
  await scope.register(attesterRoutes);
  await scope.register(sponsorRoutes);
  await scope.register(streamRoutes);
}

/**
 * Builds the HTTP API without starting the indexer or listening.
 *
 * Kept separate from `index.ts` so route tests can drive the real app
 * through `app.inject()` against a throwaway database.
 */
export async function buildApp(
  opts: BuildAppOptions = { logger: { level: env.LOG_LEVEL } },
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: withRedactedLogging(opts.logger),
    logController: new QuietProbeLogController(),
    trustProxy: true,
    genReqId,
  });

  const isMaintenance =
    opts.maintenanceMode ??
    (process.env.MAINTENANCE_MODE === 'true' || env.MAINTENANCE_MODE === 'true');

  if (isMaintenance) {
    app.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0]!.split('#')[0]!;
      if (
        path === '/health' ||
        path === '/v1/health' ||
        path === '/metrics' ||
        path === '/openapi.json'
      ) {
        return;
      }

      const language = negotiateLanguage(req.headers['accept-language']);
      const seconds = String(MAINTENANCE_RETRY_AFTER_SECONDS);
      reply
        .code(503)
        .header('retry-after', seconds)
        .header('cache-control', NO_STORE)
        .send({
          error: 'maintenance_mode',
          message: errorMessage(
            'maintenance_mode',
            language,
            `Service is undergoing maintenance, retry in ${seconds} seconds`,
            { seconds },
          ),
        });
    });
  }

  // Every route the app and its plugins register, prefix already applied.
  // The not-found handler reads this to tell a wrong verb from an unknown
  // path (#126), so the hook is installed before anything is registered.
  const registeredRoutes: { method: string | string[]; url: string }[] = [];
  app.addHook('onRoute', (routeOptions) => {
    registeredRoutes.push({ method: routeOptions.method, url: routeOptions.url });
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const configuredApiKeys = parseApiKeyHashes(env.API_KEY_HASHES);
  app.decorateRequest('apiKeyId', null);
  app.addHook('onRequest', (req, _reply, done) => {
    req.apiKeyId = apiKeyIdForHeader(req.headers['x-api-key'], configuredApiKeys);
    done();
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'SCI Healthcare API',
        description:
          'Read-only API for the SCI Healthcare care-voucher protocol on Stellar. ' +
          'All monetary amounts are decimal strings representing i128 values in ' +
          'base units (stroops). A 7-decimal Stellar asset like USDC uses 10^7 ' +
          'base units per whole token, so "30000000" = 3.0000000 USDC. Amounts ' +
          'are strings, not numbers, because they can exceed Number.MAX_SAFE_INTEGER.',
        // Same source as GET /version, so the spec cannot drift from the
        // package the way a literal did.
        version: APP_VERSION,
      },
    },
    transform: jsonSchemaTransform,
    // `transform` converts each route's own schemas; this second hook runs on
    // the finished document, which is where examples and error statuses can be
    // added without touching a response body (`schema.response` is compiled
    // into the live serializer, so declaring one here would be a breaking
    // change under docs/api-policy.md). See src/lib/openapi.ts.
    transformObject: openapiDocsTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
  });

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    methods: ['GET'],
    // `Link` carries the RFC 8288 `rel="next"` page on list routes (#248), so
    // browser clients must be able to read it.
    exposedHeaders: ['Link', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'],
  });

  await app.register(compress);
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(rateLimit, {
    ...DEFAULT_RATE_LIMIT,
    enableDraftSpec: true,
    keyGenerator: (req) => (req.apiKeyId ? `api-key:${req.apiKeyId}` : req.ip),
  });

  // Every response, including errors and 404s, carries the id that appears
  // in the matching log line, plus the configured Stellar network name.
  //
  // The same hook adds HTTP caching for the read routes. It lives here, in
  // one place, so routes stay unchanged and cannot forget it. The validator
  // is the indexer cursor plus the request URL: the data cannot have changed
  // without a new ledger, and a different filter is a different resource.
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-request-id', req.id);
    reply.header('x-stellar-network', env.STELLAR_NETWORK);

    const policy = cachePolicy(req.routeOptions.url);
    if (policy === NO_STORE) {
      reply.header('cache-control', NO_STORE);
      return payload;
    }
    if (policy === null) return payload;

    // Errors (a missing voucher, a rate-limited client, a database failure)
    // must not be reused: the next request may well succeed.
    if (reply.statusCode !== 200) {
      reply.header('cache-control', NO_STORE);
      return payload;
    }

    reply.header('cache-control', CACHE_CONTROL);
    const lastLedger = await lastIndexedLedger();
    // The read model could not be inspected, so there is no honest validator
    // to offer; serve the response uncacheable rather than lie about it.
    if (lastLedger === null) {
      reply.header('cache-control', NO_STORE);
      return payload;
    }

    const etag = cacheEtag(lastLedger, req.url);
    reply.header('etag', etag);

    if (matchesEtag(req.headers['if-none-match'], etag)) {
      // Returning null drops the body; Fastify handles 304 framing.
      reply.code(304);
      return null;
    }

    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    const { statusCode, body, headers } = errorEnvelope(err, req.headers['accept-language']);
    if (statusCode >= 500) req.log.error({ err }, 'request failed');
    else req.log.warn({ err }, 'request rejected');
    // A database outage answers Retry-After with its 503 (#133); every other
    // error has none, so this is normally an empty loop.
    for (const [name, value] of Object.entries(headers ?? {})) reply.header(name, value);
    reply.code(statusCode).send(body);
  });

  // `registeredRoutes` only fills up as scopes register, and the first request
  // cannot arrive before that is finished, so the lookup table is collapsed on
  // demand and kept from then on.
  let routePatternList: RoutePattern[] | null = null;
  const knownPaths = (): RoutePattern[] => (routePatternList ??= routePatterns(registeredRoutes));

  app.setNotFoundHandler((req, reply) => {
    const language = negotiateLanguage(req.headers['accept-language']);
    const path = req.url.split('?')[0]!.split('#')[0]!;

    // A known path called with a verb it does not serve is 405, not 404: the
    // endpoint exists, the method does not. `Allow` says which ones do.
    const allowed = allowedMethods(knownPaths(), req.method, req.url);
    if (allowed) {
      const list = allowed.join(', ');
      return reply
        .code(405)
        .header('allow', list)
        .send({
          error: 'method_not_allowed',
          message: errorMessage(
            'method_not_allowed',
            language,
            `Method ${req.method} not allowed for ${path}; allowed: ${list}`,
            { method: req.method, path, allowed: list },
          ),
        });
    }

    // Same envelope and code as everything else; only the wording follows
    // the request's Accept-Language (#157). The method and URL stay in the
    // message in every language — they are what support needs to see.
    const message = errorMessage(
      'route_not_found',
      language,
      `Route ${req.method} ${req.url} not found`,
      { method: req.method, url: req.url },
    );
    reply.code(404).send({
      error: 'route_not_found',
      message,
    });
  });

  app.get('/openapi.json', { schema: { hide: true } }, () => {
    return app.swagger();
  });

  // The published JSON Schema for the off-chain document (#272), so a clinic
  // can validate its file before publishing the pointer. Hidden from the
  // OpenAPI document like the other non-data routes; `docs/api-reference.md`
  // documents it for humans.
  app.get('/schemas/provider-metadata.json', { schema: { hide: true } }, (_req, reply) => {
    reply.header('cache-control', 'public, max-age=86400');
    return providerMetadataJsonSchema;
  });

  // Labelled by route pattern, not URL, so ids in paths cannot blow up the
  // number of series. Unmatched requests share one label.
  app.addHook('onResponse', async (req, reply) => {
    if (req.routeOptions.url === '/metrics') return;
    const labels = {
      method: req.method,
      route: req.routeOptions.url ?? 'unmatched',
      status_code: String(reply.statusCode),
    };
    apiKeyRequests.inc({ api_key_id: req.apiKeyId?.slice(0, 8) ?? 'anonymous' });
    httpRequests.inc(labels);
    httpDuration.observe(labels, reply.elapsedTime / 1000);
  });

  // Scraped by a monitoring system on a fixed interval, so it must not share
  // the public per-IP budget.
  app.get(
    '/metrics',
    { schema: { hide: true }, config: { rateLimit: false } },
    async (_req, reply) => {
      reply.header('content-type', registry.contentType);
      return registry.metrics();
    },
  );

  // RFC 9116 security contact — intentionally not rate-limited so automated
  // scanners can always reach it, and not cached so an updated Expires is
  // served immediately.
  app.get(
    '/.well-known/security.txt',
    { schema: { hide: true }, config: { rateLimit: false } },
    async (_req, reply) => {
      reply.header('content-type', 'text/plain; charset=utf-8').header('cache-control', NO_STORE);
      return [
        'Contact: https://github.com/Godgift-care/sci-healthcare-backend/security/advisories/new',
        'Policy: https://github.com/Godgift-care/sci-healthcare-backend/blob/main/SECURITY.md',
        `Expires: ${SECURITY_TXT_EXPIRES}`,
        '',
      ].join('\n');
    },
  );

  // `/v1` is the canonical API. The unversioned paths stay as aliases for
  // clients already deployed against them, and say so on every response.
  await app.register(
    async (v1) => {
      await registerRoutes(v1);
    },
    { prefix: '/v1' },
  );

  await app.register(async (legacy) => {
    legacy.addHook('onSend', async (req, reply, payload) => {
      reply.header('deprecation', 'true');
      // A list route may already have set `rel="next"` (#248); keep it and
      // append the alias's successor link instead of replacing the page link.
      const successor = `<${v1Path(req.url)}>; rel="successor-version"`;
      const existing = reply.getHeader('link');
      reply.header(
        'link',
        existing === undefined ? successor : `${String(existing)}, ${successor}`,
      );
      return payload;
    });
    await registerRoutes(legacy);
  });

  return app;
}

function v1Path(url: string): string {
  const path = url.replace(/[\r\n]/g, '');
  if (path.startsWith('/v1/') || path === '/v1') return path;
  return `/v1${path.startsWith('/') ? path : `/${path}`}`;
}
