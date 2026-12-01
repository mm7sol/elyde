# {{PROJECT_NAME}}

A Solidity `Counter` contract built with Foundry, ready for Elysium.

- `src/Counter.sol`: the contract
- `test/Counter.t.sol`: tests (no dependencies to install)
- `foundry.toml`: compiler settings and the Elysium RPCs

## Build and test

```bash
forge build
forge test
```

## Deploy in one click

Open the **Deploy** tab and press **Deploy**. Elyde creates a dev wallet
the first time (a Foundry keystore called `elyde-deploy`), checks its balance,
runs `forge build`, `forge test` and `forge create`, then shows the contract
address and the explorer link. If the wallet is empty, copy its address from the
Deploy tab and get testnet HYPE from the faucet (`echo $EL_FAUCET`).

## Or deploy from the terminal

Your terminal already points `cast` and `forge` at the testnet (`$ETH_RPC_URL`).

1. Create a throwaway dev wallet, stored encrypted on this server (you pick a password):

   ```bash
   mkdir -p ~/.foundry/keystores
   cast wallet new ~/.foundry/keystores dev
   cast wallet address --account dev
   ```

2. Get free testnet HYPE for that address: open `$EL_FAUCET` (run `echo $EL_FAUCET`).

3. Deploy:

   ```bash
   forge create src/Counter.sol:Counter --account dev --broadcast
   ```

4. Use it (replace `0xYourContract` with the "Deployed to" address):

   ```bash
   cast send 0xYourContract "increment()" --account dev
   cast call 0xYourContract "number()(uint256)"
   ```

See it on the explorer: `echo $EL_EXPLORER`.

Keep this wallet for testing only. Never import a real wallet's key on a server.
