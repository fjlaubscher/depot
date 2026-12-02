# Local OIDC

Prerequisites: Node 24, pnpm 10, and Docker Compose. From the repository root:

```sh
docker compose -f compose/docker-compose.yaml config --quiet
docker compose -f compose/docker-compose.yaml up -d
node scripts/check-sync.mjs oidc
```

The check waits up to 90 seconds for discovery and verifies the two fixed subjects
in the realm, without writing or displaying any tokens. Requests time out after 5 seconds.
Keycloak 26.8.1 listens only on `127.0.0.1:8080`.
Dummy accounts: `alice` / `alice-dev-only`, `bob` / `bob-dev-only`.
Console: `http://localhost:8080`, administrator `admin` / `admin-dev-only`.
These credentials and the password-grant client `muster-check` are for development only.
`muster-web` requires PKCE S256 and does not allow the password grant.

To reset:

```sh
docker compose -f compose/docker-compose.yaml down
docker compose -f compose/docker-compose.yaml up -d
node scripts/check-sync.mjs oidc
```

`restart` preserves administrative changes; recreating the container loses them.
No data volume is mounted. Subjects remain the same; keys may change.
Google will be integrated directly in T03. No document transfers
are included here. The local PWA works without Keycloak.

## Pages API

Create `.env.local` at the repository root from the example, then run:

```sh
cp compose/pages.env.example .env.local
pnpm dev:wrangler
```

The command builds core, sync, and web, then serves Muster and its API at
`http://localhost:8788`. `npm run dev:wrangler` runs the same script (pnpm is still required).
Wrangler automatically loads `.env.local`, which Git ignores; do not also create
`.dev.vars`, as that file would take precedence over `.env.local`.

In another terminal: `node scripts/check-sync.mjs api`. Vite alone does not serve the API.
The explicit date matches the installed Workers runtime. No secret file is required;
`pages.env.example` lists the variables. HTTPS is required in deployments; the HTTP
exception only allows the exact local issuer/JWKS pair. The JWKS cache lasts 10 minutes,
refreshes are at least 30 seconds apart, and the network timeout is 5 seconds.
After recreating Keycloak, restart Wrangler to clear its key cache.

To check the service worker against the build served by Pages:

```sh
WEB_BASE_URL=http://localhost:8788 pnpm --filter @depot/web exec playwright test sync-cache.spec.ts
```

The same command works with `CI=true`, without starting Vite.

## Optional sign-in in the PWA (T02)

The realm enables “Remember me”. Recreate the local container after changing
the imported file (`docker compose -f compose/docker-compose.yaml up -d --force-recreate keycloak`).
Development accounts remain dummy accounts. Guest data stays local;
signing in does not transfer any documents or associate them with the account yet.

Create `packages/web/.env.local` for the public **Vite build** configuration:

```dotenv
VITE_SYNC_AUTH_PROVIDER=keycloak
VITE_KEYCLOAK_URL=http://localhost:8080
VITE_KEYCLOAK_REALM=muster-dev
VITE_KEYCLOAK_CLIENT_ID=muster-web
```

`VITE_SYNC_AUTH_PROVIDER` and `SYNC_AUTH_PROVIDER` are required for the PWA and API,
respectively. Only the exact values `keycloak` and `google` are valid.
A missing, empty, or invalid value disables the corresponding side, with no default
provider. The disabled API rejects requests without contacting the OIDC provider.

### Google sign-in (T03)

For a Google installation, configure the Vite build in `packages/web/.env.local`:

```dotenv
VITE_SYNC_AUTH_PROVIDER=google
VITE_GOOGLE_CLIENT_ID=<Google Web client ID>
```

Configure the API separately in the `.env.local` file at the repository root:

```dotenv
SYNC_AUTH_PROVIDER=google
SYNC_GOOGLE_CLIENT_ID=<same Google Web client ID>
```

Keycloak variables are not needed in this mode. The client ID is public;
do not add any OAuth secret to the build. Register the exact origins in the Web
client in the Google console. The flow uses the GIS JavaScript callback,
without a `login_uri` or code exchange endpoint. The library comes from
`https://accounts.google.com/gsi/client` and loads after activation.

If the deployment enforces a CSP or COOP policy, check the directives required
by the [official GIS setup guide](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid),
especially for the script, iframes, and sign-in windows. Test One Tap/FedCM session
restoration on an authorized HTTPS origin; a localhost test does not validate
all SaaS deployment behavior.

For the real-world check, open settings, request sign-in, then use the official
Google button. Verify the connected state, close and reopen Muster, then check
session restoration or native confirmation. Also test offline, after expiration,
and after signing out. Other Google services remain signed in;
signing out of Muster does not revoke Google consent.
Check browser storage and the cache: no tokens should persist.
Record results for Chrome/FedCM, a browser that restricts session restoration,
and the installed PWA when these environments are available. Mocked tests
do not replace this check with a real Google client.

These values are separate from `.env.local` at the repository root, which configures
validation by the Pages gateway. Any Vite change requires a rebuild. HTTP is only
allowed for this exact local Keycloak URL; use HTTPS in deployments.
For a different `VITE_APP_BASE_PATH`, explicitly register the
`<origin><base>/auth/callback` and `<origin><base>/silent-check-sso.html` callback URLs
and the `<origin><base>/settings` logout return URL in Keycloak, without wildcards.
The API stays at `/api/sync/me` at the root of the same origin.

```sh
docker compose -f compose/docker-compose.yaml up -d
node scripts/check-sync.mjs oidc
pnpm dev:wrangler
# In another terminal:
node scripts/check-sync.mjs api
SYNC_AUTH_E2E=1 WEB_BASE_URL=http://localhost:8788 pnpm --filter @depot/web exec playwright test sync-auth.spec.ts sync-cache.spec.ts
```

The real-world test disables tracing, video, and screenshots; its cookies stay in memory.
It recreates a browser context, copying only the cookies and then the confirmed local
activation preference, because IndexedDB is isolated to each Playwright context.
It does not test physically closing the browser or its persistent profile.
Session restoration tries a silent iframe for up to 5 seconds, without a forced
redirect. Blocked third-party cookies are covered by unit mocks; when blocked,
“Connection required” allows manual sign-in. Offline, the PWA remains usable
and does not attempt to validate an identity.

Timeouts remain at the Keycloak 26.8.1 defaults (no realm overrides):
access token 300 s, idle SSO session 1,800 s, maximum 36,000 s.
Remember Me timeouts set to 0 inherit the SSO timeouts. “Remember me” makes the cookie
persistent, but does not guarantee any duration beyond server and browser limits.
Muster does not persist any access tokens, refresh tokens, or ID tokens.

Signing out offline clears tokens and the local activation preference without leaving
Muster, and indicates that the provider session may remain open. After navigating
to Keycloak, a network outage is handled by the provider page: Muster cannot
observe its outcome, but remains signed out locally on return.

## T05 S3 contract

SeaweedFS 4.53 runs as a single master, filer, volume and S3 gateway with persistent
`seaweedfs-data`. Only S3 is published on loopback port 8333. Flags were checked
against [the 4.53 source](https://github.com/seaweedfs/seaweedfs/blob/4.53/weed/command/server.go).
The dummy identity is limited to `muster-dev`; do not use it in production.

Start with `docker compose -f compose/docker-compose.yaml up -d seaweedfs`.
Export the six `SYNC_S3_*` values from `pages.env.example` in your test terminal,
then run:

```sh
SYNC_S3_CONTRACT=true SYNC_S3_INIT_LOCAL=true pnpm --filter @depot/sync exec vitest run src/s3.contract.test.ts
```

The explicit local opt-in creates only `muster-dev`, accepts an already existing
bucket, and never enables versioning. The contract uses unique keys and deletes
only its own objects. A missing variable fails explicit contract mode.
Restarting the container preserves its volume. Never remove the volume to initialize it.
For R2 use a dedicated private, unversioned test bucket, HTTPS endpoint, region `auto`
and real credentials outside Git; omit `SYNC_S3_INIT_LOCAL` and the HTTP exception.
Server-only variables are `SYNC_S3_ENDPOINT`, `SYNC_S3_REGION`, `SYNC_S3_BUCKET`,
`SYNC_S3_ACCESS_KEY_ID`, `SYNC_S3_SECRET_ACCESS_KEY`, `SYNC_S3_ALLOW_LOCAL_HTTP`.
Do not enable writes on a provider/topology until its real contract passes.
