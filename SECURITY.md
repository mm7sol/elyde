# Sécurité d'Elyde

Version texte de la page https://elyde.fun/security/.

## En bref

Elyde n'est pas un bac à sable par défaut. Le terminal et les agents tournent en tant que l'utilisateur `dev` sur ton hôte. Ne mets jamais de seed phrase, de clé privée mainnet ou de clé API de production sur le serveur.

## Ce que l'installeur fait

- Pas de sudo sans mot de passe pour `dev` par défaut. Opt-in avec `ELYDE_SUDO=1` seulement si nécessaire.
- Le pare-feu n'ouvre que SSH, HTTP et HTTPS, et détecte le vrai port SSH pour ne pas te verrouiller dehors.
- HTTPS automatique via Caddy ; l'application écoute sur `127.0.0.1:3100` derrière le proxy.
- Sessions signées, `HttpOnly`, `SameSite=Lax` et `Secure` derrière HTTPS. Les WebSockets vérifient l'origine et exigent une session.
- Le premier compte est protégé par un code d'installation à usage unique ; une fois le propriétaire créé, les inscriptions sont fermées sur une installation perso.
- Mises à jour de sécurité automatiques via `unattended-upgrades`.
- Le dossier `server/`, la base JSON et `.env` ne sont jamais servis par l'application web.

## Ce qu'il ne fait pas

- Pas de bac à sable par agent en mode perso. Un agent peut lire et écrire tous les fichiers accessibles à `dev`, exécuter des commandes et accéder au réseau.
- Pas de coffre-fort à secrets. Les identifiants des agents vivent dans le home de `dev`, en clair dans les fichiers gérés par chaque fournisseur.
- Pas de sauvegarde hors site automatique. Les sauvegardes sont une commande à lancer et à copier ailleurs.
- Pas de récupération par email. La récupération de mot de passe se fait en ligne de commande sur le serveur.

## Les agents exécutent du code

Un agent de code n'est pas une fenêtre de chat. Il peut installer des paquets, modifier des fichiers, lire des variables d'environnement et envoyer des données sur le réseau. Traite-le comme un collaborateur non fiable avec un shell.

- Garde les vrais wallets, les seed phrases et les clés mainnet sur ton propre appareil, jamais sur le serveur.
- Préfère des clés API à portée limitée. Révoque-les quand un projet est terminé.
- Relis les diffs avant de déployer. Garde les déploiements mainnet manuels.
- Épingle les versions des agents si la chaîne d'approvisionnement t'inquiète.
- Ne colle pas de secrets dans un terminal qu'un agent peut lire, y compris ses propres logs.

## Wallets

Le workspace démarre sur Elysium testnet, et les modèles utilisent un keystore Foundry jetable créé sur le serveur. Ce keystore sert aux expériences testnet, pas à des fonds. Un serveur n'est pas un wallet : utilise du matériel ou ton propre appareil pour tout ce qui a de la valeur réelle.

## Serveurs partagés

Le mode perso est mono-propriétaire pour une raison : le terminal tourne sur l'hôte. Si tu veux donner des comptes à d'autres personnes, utilise le bac à sable Docker pour que chaque utilisateur ait un conteneur avec des limites CPU/RAM, sans privilèges et sans accès au système de fichiers de l'hôte. Ne lance pas le mode hébergé avec les shells locaux activés.

## Checklist d'exploitation

- **SSH** : utilise des clés, désactive la connexion par mot de passe et garde le vrai port SSH ouvert. L'installeur le détecte, mais vérifie après un changement de fournisseur.
- **Sauvegardes** : archive `server/data` et `/home/dev/workspace`, copie l'archive hors du VPS et teste une restauration.
- **Mises à jour** : relance la commande d'installation. Le nouveau paquet est vérifié avant de toucher à l'ancienne installation, et les données et réglages sont conservés.
- **Logs** : `journalctl -u elyde -f` pour l'application, `/var/log/elyde-install.log` pour l'installeur.

## Signaler une faille en privé

**Ne publie pas de secret ni de détail d'exploit dans une issue publique.**

- Si tu utilises une instance hébergée par quelqu'un d'autre, contacte l'opérateur de l'instance (la personne qui t'a donné la commande d'installation) en privé.
- Si tu utilises ce dépôt, ouvre un **GitHub Security Advisory privé** : onglet **Security** du dépôt → **Report a vulnerability**. Le rapport reste privé le temps de la correction.
- Si tu penses que ton propre serveur est compromis : révoque tous les identifiants d'agents, réinitialise le mot de passe du propriétaire pour révoquer les sessions, et reconstruis depuis un VPS propre si tu ne peux pas expliquer le changement.

## Statut

Elyde est une version self-hosted précoce. Le modèle de sécurité ci-dessus décrit ce que le code cherche à faire ; valide-le sur ton propre serveur avant d'exposer quelque chose de valeur. La sécurité est un processus, pas un badge.
