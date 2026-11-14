import { createSyncHandler, createS3Store, type SyncConfig, type S3Config } from '@depot/sync';

type Env = Partial<
  Record<
    | 'SYNC_AUTH_PROVIDER'
    | 'SYNC_GOOGLE_CLIENT_ID'
    | 'SYNC_OIDC_ISSUER'
    | 'SYNC_OIDC_AUDIENCE'
    | 'SYNC_OIDC_JWKS_URL'
    | 'SYNC_OIDC_ALLOW_LOCAL_HTTP'
    | 'SYNC_S3_ENDPOINT'
    | 'SYNC_S3_REGION'
    | 'SYNC_S3_BUCKET'
    | 'SYNC_S3_ACCESS_KEY_ID'
    | 'SYNC_S3_SECRET_ACCESS_KEY'
    | 'SYNC_S3_ALLOW_LOCAL_HTTP',
    string
  >
>;
let cached: { key: string; handler: ReturnType<typeof createSyncHandler> } | undefined;

export async function onRequest({
  request,
  env
}: {
  request: Request;
  env: Env;
}): Promise<Response> {
  try {
    if (env.SYNC_AUTH_PROVIDER !== 'keycloak' && env.SYNC_AUTH_PROVIDER !== 'google')
      throw new Error('Sync disabled');
    const config: SyncConfig =
      env.SYNC_AUTH_PROVIDER === 'google'
        ? { provider: 'google', clientId: env.SYNC_GOOGLE_CLIENT_ID ?? '' }
        : {
            provider: 'keycloak',
            issuer: env.SYNC_OIDC_ISSUER ?? '',
            audience: env.SYNC_OIDC_AUDIENCE ?? '',
            jwksUrl: env.SYNC_OIDC_JWKS_URL ?? '',
            allowLocalHttp: env.SYNC_OIDC_ALLOW_LOCAL_HTTP === 'true'
          };
    const storage: S3Config = {
      endpoint: env.SYNC_S3_ENDPOINT ?? '',
      region: env.SYNC_S3_REGION ?? '',
      bucket: env.SYNC_S3_BUCKET ?? '',
      accessKeyId: env.SYNC_S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.SYNC_S3_SECRET_ACCESS_KEY ?? '',
      allowLocalHttp: env.SYNC_S3_ALLOW_LOCAL_HTTP === 'true'
    };
    const key = JSON.stringify([config, storage]);
    if (cached?.key !== key) {
      let store;
      try {
        store = createS3Store(storage);
      } catch {
        /* Identity remains available without storage. */
      }
      cached = { key, handler: createSyncHandler(config, store) };
    }
    return await cached.handler(request);
  } catch {
    return Response.json(
      { error: 'unavailable' },
      {
        status: 503,
        headers: { 'Cache-Control': 'no-store' }
      }
    );
  }
}
