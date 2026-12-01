# Elyde

Poste de dev dans le navigateur pour builders crypto (Elysium) : terminal, projets, agents de code en parallèle, historique avec retour en arrière, déploiement en un clic et aperçu.

- Site : https://elyde.fun
- Démo : https://elyde.fun/demo/
- X : https://x.com/Elyde_Elysium

Elyde se self-host : chaque utilisateur installe le serveur sur sa propre machine ou son propre VPS. Aucun compte hébergé n'est requis.

## Ce qu'il y a dans ce dépôt

| Dossier / fichier | Rôle |
|---|---|
| `server/` | Le serveur Node : API, auth (email + wallet EVM), admin, terminaux, tâches d'agents, historique, déploiement. |
| `app/` | Le workspace (interface) : terminal, éditeur de fichiers, tâches, historique, déploiement, agents. Style Olympe par défaut. |
| `server/templates/` | Les modèles de projets : **contrat** (Foundry Counter), **ERC-20** (Foundry) et **dApp Elysium**. |
| `server/sandbox/` | L'image Docker du terminal isolé (mode multi-utilisateurs). |
| `server/features.mjs` | Tâches d'agents en parallèle, historique/checkpoints, déploiement en un clic. |
| `server/server.mjs` | Point d'entrée : API, sessions, fichiers, terminaux, admin. |
| `install.sh` | Installation en une commande sur un serveur Ubuntu/Debian vierge. |
| `server/.env.example` | Toutes les options de configuration. |

## Prérequis

- **Node.js 20+** et npm.
- **Docker** (recommandé) pour isoler les terminaux quand plusieurs comptes utilisent le serveur.
- **Foundry** (`forge`, `cast`, `anvil`) pour compiler, tester et déployer les templates Solidity.
- Un serveur Linux (Ubuntu 22.04/24.04 ou Debian 12) pour l'installation en production ; Windows/macOS suffisent pour le développement local.

## Lancer en local

```bash
cd server
npm install
cp .env.example .env   # optionnel : tout a une valeur par défaut
npm start
```

Ouvre ensuite **http://localhost:3100/app/**.

Le premier compte créé devient propriétaire/admin. Ensuite, les inscriptions sont fermées ou protégées par des codes d'invitation selon la configuration.

Commandes utiles (depuis `server/`) :

```bash
npm start                                  # lance le serveur
npm test                                   # tests API
npm run invite -- 5                        # crée 5 codes d'invitation (serveur arrêté)
npm run make-admin -- moi@example.com      # promeut un compte admin
npm run reset-password -- moi@example.com  # mot de passe aléatoire + sessions révoquées
npm run build-sandbox                      # construit l'image Docker elyde-sandbox
```

## Installation sur un serveur (mode perso)

Sur un VPS Ubuntu/Debian vierge, avec un nom de domaine ou une IP :

```bash
curl -fsSL https://TON-SITE/install.sh | sudo bash -s -- https://TON-SITE
```

Le script installe Node 22, Git, les outils de build, Foundry, l'application en service systemd, Caddy pour le HTTPS automatique, configure le pare-feu (SSH/HTTP/HTTPS uniquement) et les mises à jour de sécurité. À la fin, il affiche l'adresse du workspace et un **code d'installation** : le premier compte créé avec ce code devient propriétaire.

Relancer la même commande met à jour l'installation : le nouveau paquet est vérifié avant de toucher à l'ancien, `server/data/` et `server/.env` sont conservés, puis le service redémarre.

### Options d'installation

| Variable | Effet |
|---|---|
| `ELYDE_DOMAIN=dev.example.com` | Utilise ton domaine (sinon `<ip>.sslip.io`). |
| `ELYDE_NETWORK=mainnet` | Passe les templates/déploiements sur Elysium mainnet (testnet par défaut). |
| `ELYDE_SSH_PORT=2222` | Si ton SSH n'est pas sur le port 22. |
| `ELYDE_SWAP=0` | Désactive la création automatique de swap. |
| `ELYDE_SUDO=1` | Donne sudo au user `dev` (désactivé par défaut). |

## Configuration

Copie `server/.env.example` en `server/.env` et ajuste ce dont tu as besoin. Tout est optionnel. Les réglages principaux :

- `HOST` / `PORT` : écoute du serveur (`127.0.0.1:3100` par défaut).
- `MAX_USERS`, `INVITE_REQUIRED`, `STARTING_CREDITS` : gestion des comptes.
- `ADMIN_EMAILS` : emails promus admin automatiquement.
- `SANDBOX` (`auto` / `docker` / `local`) : mode des terminaux.
- `SANDBOX_CPUS`, `SANDBOX_MEMORY`, `SANDBOX_IDLE_MINUTES` : limites des conteneurs.
- `MAX_TERMINALS_PER_USER`, `MAX_PARALLEL_TASKS` : limites par utilisateur.
- `CHAIN_NETWORK` : `testnet` (chain 99801) ou `mainnet` (chain 99901).
- `MODE` : `personal` (installation perso) ou `hosted` (serveur partagé).
- `TREASURY_WALLET`, `PAYMENT_CLUSTER`, `HOURLY_RATE` : ancien mode hébergé avec paiements SOL/USDC. Une installation perso n'en a pas besoin.

## Sécurité

Elyde n'est pas un bac à sable par défaut : le terminal et les agents tournent en tant que `dev` sur l'hôte. Ne mets jamais de seed phrase, de clé privée mainnet ou de clé API de production sur le serveur.

Pour plusieurs utilisateurs, active Docker : chaque personne obtient un conteneur avec des limites CPU/RAM et sans accès aux fichiers de l'hôte.

Voir [`SECURITY.md`](SECURITY.md) pour le modèle de sécurité complet et la procédure de signalement.

## Licence

[AGPL-3.0](LICENSE).
