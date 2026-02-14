# Roya Local Voice

Roya est une alternative locale, légère et open source à Discord, pensée pour un usage simple, sobre et sécurisé.

## Points clés

- Serveur local-first (Node natif) avec état persistant chiffré au repos
- Chat E2E (ECDH P-256 + AES-GCM)
- Certification entre comptes (ECDSA P-256)
- Canaux texte/voix avec permissions avancées
- Calls WebRTC (mute, deafen, partage écran HD)
- Profils enrichis (statut, bio, pronoms, couleur, avatar glyph)
- PWA installable sur macOS
- Proposition de mise à jour automatique (tags Git + release)
- Déploiement simple (local, Docker, docker compose)

## Architecture

```
app/
  index.html            # UI
  styles.css            # design system épuré
  app.js                # logique client temps réel + WebRTC
  crypto.js             # crypto client (E2E + identité)
  service-worker.js     # cache offline PWA
server/
  server.js             # HTTP API + static
  state.js              # domaine (accounts/channels/messages/roles)
  security.js           # headers de sécurité
  lib/fingerprint.js    # fingerprint JWK
  persistence/secureStore.js # snapshot chiffré AES-256-GCM
tests/
  nonregression.test.js
  performance.test.js
  security.test.js
  persistence.test.js
```

## Persistance sécurisée

- Le serveur persiste l’état (salons, messages chiffrés relayés, rôles, profils, certificats, comptes) dans `data/server-state.enc`.
- Le fichier est chiffré en AES-256-GCM avec clé dérivée via scrypt.
- Le client conserve son identité cryptographique localement pour garder le même compte entre redémarrages.
- Clé d’encryption:
  - `ROYA_STORE_KEY` (recommandé en production), ou
  - fichier local `data/.server-store.key` (auto-généré, permissions restreintes).

### `.env` et clé de chiffrement (important)

- `ROYA_STORE_KEY` est la clé qui protège le fichier persistant chiffré du serveur (`data/server-state.enc`).
- Si cette clé change, l’ancien état ne pourra plus être déchiffré.
- En local simple: pas obligatoire, le serveur peut auto-générer une clé locale dans `data/.server-store.key`.
- Pour Docker/open source/restart propre: il faut définir `ROYA_STORE_KEY` dans `.env` pour garder une clé stable.
- Commande recommandée (une seule fois):

```bash
npm run setup:local
```

Cette commande:
- crée `.env` si absent
- génère une clé robuste automatiquement
- installe les dépendances

## Lancer en local (macOS)

### Option simple

```bash
npm run setup:local
npm run dev:secure
```

Ouvrir: [http://localhost:4173](http://localhost:4173)

### Option avec clé explicite (recommandée)

```bash
cp .env.example .env
# remplacer ROYA_STORE_KEY dans .env
export $(cat .env | xargs)
npm run dev
```

## Déploiement Docker

```bash
cp .env.example .env
# remplacer ROYA_STORE_KEY

docker compose --env-file .env up --build -d
```

Application: [http://localhost:4173](http://localhost:4173)

## Inviter des personnes

Partage l’URL affichée dans l’interface.

Pour accès externe:
- ouverture/forward du port 4173, ou
- tunnel sécurisé (Tailscale, Cloudflare Tunnel, etc.)

## Sécurité intégrée

- CSP stricte + headers de durcissement HTTP
- Validation stricte des payloads
- Permissions rôles (`owner`, `moderator`, `member`)
- Contrôle d’accès par salon (public/privé)
- Signal WebRTC autorisée uniquement si participants dans le même salon vocal
- Chiffrement-at-rest des snapshots serveur

## Mises à jour proposées aux utilisateurs

Objectif: quand tu pousses un tag `v*` depuis `main`, les apps des users voient une proposition de mise à jour dans le menu `Paramètres`.

### 1) Workflow GitHub

Le repo inclut `.github/workflows/release-on-tag.yml`:
- déclenchement sur `push` de tag `v*`
- garde-fou: ne publie que si le commit taggé appartient à `main`
- publie une GitHub Release

### 2) Config app

Dans `.env`, configure:

```bash
ROYA_UPDATE_REPO=owner/repo
```

Exemple:

```bash
ROYA_UPDATE_REPO=koresha/taqwi
```

Le client interroge `/api/update` (cache TTL côté serveur) et affiche la proposition dans le menu déroulant.

### 3) Publication d'une version

```bash
git checkout main
git pull
git tag v0.2.0
git push origin main v0.2.0
```

Après publication de la release, les users voient:
- un indicateur sur le bouton `Paramètres`
- la carte de mise à jour dans le menu
- un toast lors de la première détection de la nouvelle version

## Commandes

```bash
npm run setup:local
npm run dev
npm run dev:secure
npm run start
npm run test
```

## Tests

- Non-régression: workflows complets (salons/messages/profils/rôles/vocal)
- Performance: fanout + opérations de gestion de messages
- Sécurité: headers + contrôles d’autorisation + validations
- Persistance: redémarrage + état durable chiffré
