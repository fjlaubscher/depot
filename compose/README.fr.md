# OIDC local

Prérequis : Node 24, pnpm 10 et Docker Compose. Depuis la racine :

```sh
docker compose -f compose/docker-compose.yaml config --quiet
docker compose -f compose/docker-compose.yaml up -d
node scripts/check-sync.mjs oidc
```

Le contrôle attend au plus 90 secondes la discovery et vérifie les deux sujets
fixés dans le realm, sans écrire ni afficher de jeton. Les requêtes expirent après 5 secondes.
Keycloak 26.8.1 écoute uniquement sur `127.0.0.1:8080`.
Comptes fictifs : `alice` / `alice-dev-only`, `bob` / `bob-dev-only`.
Console : `http://localhost:8080`, administrateur `admin` / `admin-dev-only`.
Ces identifiants et le client password `muster-check` sont réservés au développement.
`muster-web` exige PKCE S256 et n’autorise pas le flux password.

Pour réinitialiser :

```sh
docker compose -f compose/docker-compose.yaml down
docker compose -f compose/docker-compose.yaml up -d
node scripts/check-sync.mjs oidc
```

`restart` conserve les modifications administratives ; recréer le conteneur les perd.
Aucun volume de données n’est monté. Les sujets restent identiques ; les clés peuvent changer.
Google sera intégré directement en T03. Aucun transfert de document
n’est livré ici. La PWA locale fonctionne sans Keycloak.

## API Pages

Créer `.env.local` à la racine à partir de l’exemple, puis lancer :

```sh
cp compose/pages.env.example .env.local
pnpm dev:wrangler
```

La commande construit core, sync et web, puis sert Muster et son API sur
`http://localhost:8788`. `npm run dev:wrangler` lance le même script (pnpm reste requis).
Wrangler charge automatiquement `.env.local`, ignoré par Git ; ne pas créer de
`.dev.vars` en parallèle, car ce fichier prendrait la priorité sur `.env.local`.

Dans un autre terminal : `node scripts/check-sync.mjs api`. Vite seul ne sert pas l’API.
La date explicite correspond au runtime Workers installé. Aucun fichier secret n’est nécessaire ;
`pages.env.example` récapitule les variables. En déploiement, HTTPS est obligatoire ; l’exception
HTTP n’autorise que la paire issuer/JWKS locale exacte. Le cache JWKS dure 10 minutes, les
rafraîchissements sont espacés de 30 secondes et le délai réseau est de 5 secondes.
Après recréation de Keycloak, redémarrer Wrangler pour vider son cache de clés.

Pour vérifier le service worker sur le build servi par Pages :

```sh
WEB_BASE_URL=http://localhost:8788 pnpm --filter @depot/web exec playwright test sync-cache.spec.ts
```

La même commande fonctionne avec `CI=true`, sans lancer Vite.

## Connexion facultative dans la PWA (T02)

Le realm active « Se souvenir de moi ». Recréer le conteneur local après modification
du fichier importé (`docker compose -f compose/docker-compose.yaml up -d --force-recreate keycloak`).
Les comptes de développement restent fictifs. Les données invitées restent locales ;
la connexion ne transfère aucun document et ne les associe pas encore au compte.

Créer `packages/web/.env.local` pour la configuration publique du **build Vite** :

```dotenv
VITE_SYNC_AUTH_PROVIDER=keycloak
VITE_KEYCLOAK_URL=http://localhost:8080
VITE_KEYCLOAK_REALM=muster-dev
VITE_KEYCLOAK_CLIENT_ID=muster-web
```

`VITE_SYNC_AUTH_PROVIDER` et `SYNC_AUTH_PROVIDER` sont obligatoires, respectivement
pour la PWA et l'API. Seules les valeurs exactes `keycloak` et `google` sont valides.
Une valeur absente, vide ou invalide désactive le côté concerné, sans fournisseur
par défaut. L'API désactivée refuse les requêtes sans contacter le fournisseur OIDC.

### Connexion Google (T03)

Pour une installation Google, configurer le build Vite dans `packages/web/.env.local` :

```dotenv
VITE_SYNC_AUTH_PROVIDER=google
VITE_GOOGLE_CLIENT_ID=<client ID Web Google>
```

Configurer séparément l'API dans le fichier `.env.local` à la racine :

```dotenv
SYNC_AUTH_PROVIDER=google
SYNC_GOOGLE_CLIENT_ID=<même client ID Web Google>
```

Les variables Keycloak ne sont pas nécessaires dans ce mode. Le client ID est
public ; aucun secret OAuth ne doit être ajouté au build. Enregistrer les origines
exactes dans le client Web de la console Google. Le parcours utilise le callback
JavaScript GIS, sans `login_uri` ni endpoint d'échange de code. La bibliothèque
provient de `https://accounts.google.com/gsi/client` et se charge après activation.

Si le déploiement impose une CSP ou une politique COOP, vérifier les directives
requises par la [configuration officielle GIS](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid),
notamment pour le script, les iframes et les fenêtres de connexion. La reprise
One Tap/FedCM se teste sur une origine HTTPS autorisée ; un essai localhost ne
valide pas tous les comportements du déploiement SaaS.

Pour le contrôle réel, ouvrir les paramètres, demander la connexion puis utiliser
le bouton Google officiel. Vérifier l'état connecté, fermer et rouvrir Muster,
puis vérifier la reprise ou la confirmation native. Tester aussi sans réseau,
après expiration et après déconnexion. Les autres services Google restent
connectés ; une déconnexion Muster n'annule pas le consentement Google.
Contrôler les stockages du navigateur et le cache : aucun jeton ne doit persister.
Noter les résultats pour Chrome/FedCM, un navigateur limitant la reprise et la
PWA installée lorsque ces environnements sont disponibles. Les tests simulés
ne remplacent pas ce contrôle avec un client Google réel.

Ces valeurs sont distinctes de `.env.local` à la racine, qui configure la validation
par la passerelle Pages. Tout changement Vite nécessite un rebuild. HTTP n’est admis
que pour cette URL Keycloak locale exacte ; utiliser HTTPS en déploiement.
Pour une autre base `VITE_APP_BASE_PATH`, déclarer explicitement dans Keycloak les
retours `<origine><base>/auth/callback`, `<origine><base>/silent-check-sso.html`
et le retour de logout `<origine><base>/settings`, sans wildcard.
L’API reste à `/api/sync/me` à la racine de la même origine.

```sh
docker compose -f compose/docker-compose.yaml up -d
node scripts/check-sync.mjs oidc
pnpm dev:wrangler
# Dans un autre terminal :
node scripts/check-sync.mjs api
SYNC_AUTH_E2E=1 WEB_BASE_URL=http://localhost:8788 pnpm --filter @depot/web exec playwright test sync-auth.spec.ts sync-cache.spec.ts
```

Le test réel désactive trace, vidéo et captures ; ses cookies restent en mémoire.
Il recrée un contexte navigateur en y recopiant uniquement les cookies, puis le souhait
local confirmé, car IndexedDB est propre à chaque contexte Playwright. Il ne constitue
pas un test de fermeture physique du navigateur ni de son profil persistant.
La reprise tente une iframe silencieuse pendant au plus 5 secondes, sans redirection
forcée. Les cookies tiers bloqués sont couverts par simulation unitaire ; en cas de
blocage, « Connexion nécessaire » permet une reconnexion manuelle. Hors ligne,
la PWA reste utilisable et ne tente pas de valider une identité.

Les durées restent les valeurs par défaut de Keycloak 26.8.1 (realm sans surcharge) :
access token 300 s, session SSO inactive 1 800 s, maximum 36 000 s. Les durées
Remember Me à 0 héritent des durées SSO. « Se souvenir de moi » rend le cookie durable,
mais ne promet aucune durée au-delà des limites du serveur et du navigateur.
Aucun access token, refresh token ou ID token n’est persisté par Muster.

La déconnexion hors ligne efface les jetons et le souhait local sans quitter Muster,
et signale que la session du fournisseur peut rester ouverte. Après une navigation
vers Keycloak, une coupure réseau relève de la page du fournisseur : Muster ne peut
pas observer son résultat, mais reste déconnecté localement au retour.

## Contrat S3 T05

SeaweedFS 4.53 regroupe un master, un filer, un volume et une passerelle S3.
Le volume `seaweedfs-data` est persistant ; seul le port S3 8333 est publié sur
la boucle locale. Flags vérifiés dans les sources du tag 4.53.
L'identité fictive est limitée au bucket `muster-dev`, exclusivement en développement.

Lancer `docker compose -f compose/docker-compose.yaml up -d seaweedfs`, exporter
les six variables `SYNC_S3_*` de `pages.env.example` dans le terminal de test, puis :

```sh
SYNC_S3_CONTRACT=true SYNC_S3_INIT_LOCAL=true pnpm --filter @depot/sync exec vitest run src/s3.contract.test.ts
```

L'option locale explicite initialise uniquement `muster-dev`, accepte son existence
et n'active jamais le versioning. Le contrat utilise et nettoie ses propres clés uniques.
Une variable manquante fait échouer le mode explicite. Le redémarrage conserve le
volume : ne jamais le supprimer pour initialiser le bucket.
Pour R2, utiliser un bucket privé de validation dédié, sans versioning, un endpoint
HTTPS, la région `auto` et des secrets hors Git ; omettre `SYNC_S3_INIT_LOCAL`
et l'exception HTTP. Les variables serveur sont `SYNC_S3_ENDPOINT`, `SYNC_S3_REGION`,
`SYNC_S3_BUCKET`, `SYNC_S3_ACCESS_KEY_ID`, `SYNC_S3_SECRET_ACCESS_KEY`,
`SYNC_S3_ALLOW_LOCAL_HTTP`. Ne pas ouvrir les écritures d'un fournisseur ou d'une
topologie sans réussite de son contrat réel.
