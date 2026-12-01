# Elyde security

Text version of https://elyde.fun/security/.

## Short version

Elyde is not a sandbox by default. The terminal and the agents run as the `dev` user on your host. Never put a seed phrase, a mainnet private key or a production API key on the server.

## What the installer does

- No passwordless sudo for `dev` by default. Opt in with `ELYDE_SUDO=1` only if you need it.
- The firewall opens only SSH, HTTP and HTTPS, and detects the real SSH port so it does not lock you out.
- HTTPS is automatic through Caddy; the app listens on `127.0.0.1:3100` behind the proxy.
- Sessions are signed, `HttpOnly`, `SameSite=Lax` and `Secure` behind HTTPS. WebSockets check the Origin and require a session.
- The first account is protected by a one-time install code; once the owner exists, sign-ups are closed on a personal install.
- Automatic security updates through `unattended-upgrades`.
- The `server/` folder, the JSON database and `.env` are never served by the web app.

## What it does not do

- No per-agent sandbox in personal mode. An agent can read and write every file `dev` can, run commands and reach the network.
- No secrets vault. Agent credentials live in the `dev` user's home, in plain files managed by each provider.
- No automatic off-site backup. Backups are a command you run and copy elsewhere.
- No email recovery. Password recovery is a CLI command on the server.

## Agents are code execution

A coding agent is not a chat window. It can install packages, edit files, read environment variables and send data over the network. Treat it like an untrusted collaborator with a shell.

- Keep real wallets, seed phrases and mainnet keys on your own device, never on the server.
- Prefer scoped API keys. Revoke them when a project is done.
- Review diffs before deploying. Keep mainnet deploys manual.
- Pin agent versions if you care about supply-chain drift.
- Do not paste secrets into a terminal that an agent can read, including its own logs.

## Wallets

The workspace starts on Elysium testnet, and the templates use a throwaway Foundry keystore created on the server. That keystore is for testnet experiments, not for funds. A server is not a wallet: use hardware or your own device for anything with real value.

## Shared servers

Personal mode is single-owner for a reason: the terminal runs on the host. If you want to give accounts to other people, use the Docker sandbox so each user gets a container with CPU/RAM limits, no privileges and no access to the host filesystem. Do not run hosted mode with local shells enabled.

## Operations checklist

- **SSH**: use keys, disable password login, and keep the real SSH port open. The installer detects it, but verify after a provider change.
- **Backups**: archive `server/data` and `/home/dev/workspace`, copy the archive off the VPS, and test a restore.
- **Updates**: rerun the install command. The new package is verified before the old install is touched, and data and settings are kept.
- **Logs**: `journalctl -u elyde -f` for the app, `/var/log/elyde-install.log` for the installer.

## Report a vulnerability privately

**Do not post secrets or exploit details in a public issue.**

- If you use an instance hosted by someone else, contact the instance operator (the person who gave you the install command) privately.
- If you use this repository, open a **private GitHub Security Advisory**: the repository's **Security** tab → **Report a vulnerability**. The report stays private until it is fixed.
- If you think your own server is compromised: rotate every agent credential, reset the owner password to revoke sessions, and rebuild from a clean VPS if you cannot explain the change.

## Status

Elyde is an early self-hosted release. The security model above is what the code intends to do; validate it on your own server before exposing anything valuable. Security is a process, not a badge.
