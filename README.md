# Elyde

A browser-based dev box for crypto builders (Elysium): terminal, projects, parallel coding agents, history with rollback, one-click deploys and preview.

- Website: https://elyde.fun
- Live demo: https://elyde.fun/demo/
- X: https://x.com/Elyde_Elysium

Elyde is self-hosted: each user installs the server on their own machine or VPS. No hosted account required.

## What is in this repository

| Folder / file | Purpose |
|---|---|
| `server/` | Node server: API, auth (email + EVM wallet), admin, terminals, agent tasks, history, deployments. |
| `app/` | The workspace (UI): terminal, file editor, tasks, history, deploy, agents. Olympe theme by default. |
| `server/templates/` | Project templates: **smart contract** (Foundry Counter), **ERC-20** (Foundry) and **Elysium dApp**. |
| `server/sandbox/` | Docker image for the isolated terminal (multi-user mode). |
| `server/features.mjs` | Parallel agent tasks, history/checkpoints, one-click deploys. |
| `server/server.mjs` | Entry point: API, sessions, files, terminals, admin. |
| `install.sh` | One-command installer for a fresh Ubuntu/Debian server. |
| `server/.env.example` | All configuration options. |

## Requirements

- **Node.js 20+** and npm.
- **Docker** (recommended) to isolate terminals when several accounts use the server.
- **Foundry** (`forge`, `cast`, `anvil`) to build, test and deploy the Solidity templates.
- A Linux server (Ubuntu 22.04/24.04 or Debian 12) for production; Windows/macOS are fine for local development.

## Run locally

```bash
cd server
npm install
cp .env.example .env   # optional: everything has a default
npm start
```

Then open **http://localhost:3100/app/**.

The first account created becomes the owner/admin. After that, sign-ups are closed or guarded by invite codes depending on your configuration.

Useful commands (from `server/`):

```bash
npm start                                  # start the server
npm test                                   # API tests
npm run invite -- 5                        # create 5 invite codes (server stopped)
npm run make-admin -- me@example.com       # promote an account to admin
npm run reset-password -- me@example.com   # random password + revoke sessions
npm run build-sandbox                      # build the elyde-sandbox Docker image
```

## Install on a server (personal mode)

On a fresh Ubuntu/Debian VPS, with a domain name or an IP:

```bash
curl -fsSL https://YOUR-SITE/install.sh | sudo bash -s -- https://YOUR-SITE
```

The script installs Node 22, Git, build tools, Foundry, the app as a systemd service, Caddy for automatic HTTPS, configures the firewall (SSH/HTTP/HTTPS only) and security updates. At the end it prints the workspace URL and an **install code**: the first account created with that code becomes the owner.

Re-running the same command updates the install: the new package is verified before touching the old one, `server/data/` and `server/.env` are kept, then the service restarts.

### Installer options

| Variable | Effect |
|---|---|
| `ELYDE_DOMAIN=dev.example.com` | Use your own domain (otherwise `<ip>.sslip.io`). |
| `ELYDE_NETWORK=mainnet` | Point templates/deploys at Elysium mainnet (testnet by default). |
| `ELYDE_SSH_PORT=2222` | If your SSH is not on port 22. |
| `ELYDE_SWAP=0` | Disable automatic swap creation. |
| `ELYDE_SUDO=1` | Give the `dev` user sudo (disabled by default). |

## Configuration

Copy `server/.env.example` to `server/.env` and adjust what you need. Everything is optional. Main settings:

- `HOST` / `PORT`: server listen address (`127.0.0.1:3100` by default).
- `MAX_USERS`, `INVITE_REQUIRED`, `STARTING_CREDITS`: account management.
- `ADMIN_EMAILS`: emails automatically promoted to admin.
- `SANDBOX` (`auto` / `docker` / `local`): terminal mode.
- `SANDBOX_CPUS`, `SANDBOX_MEMORY`, `SANDBOX_IDLE_MINUTES`: container limits.
- `MAX_TERMINALS_PER_USER`, `MAX_PARALLEL_TASKS`: per-user limits.
- `CHAIN_NETWORK`: `testnet` (chain 99801) or `mainnet` (chain 99901).
- `MODE`: `personal` (personal install) or `hosted` (shared server).
- `TREASURY_WALLET`, `PAYMENT_CLUSTER`, `HOURLY_RATE`: legacy hosted mode with SOL/USDC payments. A personal install never needs these.

## Security

Elyde is not a sandbox by default: the terminal and agents run as `dev` on the host. Never put a seed phrase, a mainnet private key or a production API key on the server.

For multiple users, enable Docker: each person gets a container with CPU/RAM limits and no access to the host filesystem.

See [`SECURITY.md`](SECURITY.md) for the full security model and the disclosure procedure.

## License

[AGPL-3.0](LICENSE).
