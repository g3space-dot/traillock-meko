import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');

export function loadConfig(overrides = {}) {
  const mode = String(overrides.mode ?? process.env.MEKO_MODE ?? 'local').toLowerCase();
  if (mode !== 'local' && mode !== 'cloud') {
    throw new Error(`Invalid MEKO_MODE "${mode}". Expected "local" or "cloud".`);
  }

  const host = overrides.host ?? process.env.HOST ?? '127.0.0.1';
  const port = Number(overrides.port ?? process.env.PORT ?? 4317);
  const rawDbPath = overrides.localDbPath ?? process.env.MEKO_LOCAL_DB ?? './data/traillock_meko.db';
  const localDbPath = rawDbPath === ':memory:' ? ':memory:' : path.resolve(APP_ROOT, rawDbPath);

  const explicitDomainDb = overrides.domainDbPath !== undefined || Boolean(process.env.TRAILLOCK_DOMAIN_DB);
  const rawDomainDbPath = overrides.domainDbPath ?? process.env.TRAILLOCK_DOMAIN_DB ?? './data/traillock_domain.db';
  const domainDbPath = rawDomainDbPath === ':memory:' ? ':memory:' : path.resolve(APP_ROOT, rawDomainDbPath);

  const databaseUrl = overrides.databaseUrl ?? overrides.yugabyteDatabaseUrl ?? process.env.DATABASE_URL ?? process.env.YUGABYTE_DATABASE_URL ?? '';

  const cloudMcpUrl = overrides.cloudMcpUrl ?? process.env.MEKO_MCP_URL ?? 'https://cloud.mekodata.ai/mcp';
  const cloudApiBaseUrl = (
    overrides.cloudApiBaseUrl ?? process.env.MEKO_API_BASE_URL ?? 'https://cloud.mekodata.ai/api/v1'
  ).replace(/\/+$/, '');
  const cloudApiKey = overrides.cloudApiKey ?? process.env.MEKO_API_KEY ?? '';
  const datapackId = overrides.datapackId ?? process.env.MEKO_DATAPACK_ID ?? '';
  const datapackName = overrides.datapackName ?? process.env.MEKO_DATAPACK_NAME ?? 'traillock-ato-defense';
  const keepCallContents = String(
    overrides.keepCallContents ?? process.env.MEKO_KEEP_CALL_CONTENTS ?? 'true'
  ).toLowerCase() !== 'false';

  return {
    mode,
    host,
    port,
    localDbPath,
    domainDbPath,
    explicitDomainDb,
    databaseUrl,
    cloudMcpUrl,
    cloudApiBaseUrl,
    cloudApiKey,
    datapackId,
    datapackName,
    keepCallContents,
    yugabyteDatabaseUrl: databaseUrl,
    honestModeBanner:
      mode === 'local'
        ? 'LOCAL FIDELITY MODE — node:sqlite store implementing real Meko MCP/REST contracts (Windows fallback; no YugabyteDB binary or paid APIs required).'
        : 'MEKO CLOUD MODE — live Streamable HTTP JSON-RPC calls to /mcp and REST /api/v1 on YugabyteDB-backed Meko Cloud.'
  };
}
