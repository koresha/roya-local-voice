# Roya Local Voice

Roya est un mini "Discord local-first" open source et ultra-light:
- Serveur auto-hébergeable en local (Node natif, sans dépendance runtime)
- Canaux texte + vocaux
- Chat chiffré de bout en bout (E2E) côté client
- Calls audio WebRTC (P2P), mute micro, couper le son du call
- Partage d'écran HD en call
- Réactions rapides
- Certification entre comptes (signatures locales)
- PWA installable sur macOS

## Stack

- Backend: Node.js `http` natif + état mémoire
- Frontend: HTML/CSS/JS vanilla
- Temps réel: long-polling (signal + événements)
- Media temps réel: WebRTC mesh (P2P)
- Crypto:
  - ECDH P-256 + AES-GCM pour le chat E2E
  - ECDSA P-256 pour certifier les comptes

## Lancer en local (macOS)

1. Prérequis: Node.js 20+
2. Installation + run:

```bash
npm install
npm run dev
```

3. Ouvre: [http://localhost:4173](http://localhost:4173)

## Inviter d'autres personnes

Partage l'URL affichée dans l'app.

Pour qu'un invité externe au LAN puisse rejoindre:
- ouvrir/forward le port 4173 sur ton routeur, ou
- utiliser un tunnel sécurisé (Tailscale, Cloudflare Tunnel, etc.)

## Installer en PWA sur macOS

- Chrome/Edge: menu barre d'adresse -> "Installer l'application"
- Safari (macOS récent): Fichier -> "Ajouter au Dock"

## Commandes utiles

```bash
npm run dev
npm run start
npm run test
```

## Tests inclus

- Non-régression: flux membres/canaux/chat/voice
- Sécurité: en-têtes HTTP et validations payload
- Performance: fanout messages (mémoire)

## Notes architecture

- Les médias (audio/écran) passent en WebRTC P2P chiffré.
- Le serveur local relaie seulement la signalisation et les paquets chiffrés du chat.
- Le modèle WebRTC mesh est léger, mais recommandé pour de petits groupes (typiquement < 8-10 personnes en vocal simultané selon machine/réseau).
- L'état serveur est en mémoire (pas de base de données), optimisé pour tests rapides en local.
