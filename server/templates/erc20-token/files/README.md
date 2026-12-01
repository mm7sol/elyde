# {{PROJECT_NAME}}

A self-contained ERC-20 token built with Foundry, ready for Elysium.

- `src/Token.sol`: the token (name, symbol and supply are set when you deploy)
- `test/Token.t.sol`: tests (no dependencies to install)

## Build and test

```bash
forge build
forge test
```

## Deploy in one click

Open the **Deploy** tab and press **Deploy**. It asks for the name, symbol and supply. Elyde creates a dev wallet
the first time (a Foundry keystore called `elyde-deploy`), checks its balance,
runs `forge build`, `forge test` and `forge create`, then shows the contract
address and the explorer link. If the wallet is empty, copy its address from the
Deploy tab and get testnet HYPE from the faucet (`echo $EL_FAUCET`).

## Or deploy from the terminal

Your terminal already points `cast` and `forge` at the testnet (`$ETH_RPC_URL`).

1. Create a throwaway dev wallet, stored encrypted on this server:

   ```bash
   mkdir -p ~/.foundry/keystores
   cast wallet new ~/.foundry/keystores dev
   cast wallet address --account dev
   ```

2. Get free testnet HYPE for that address: open `$EL_FAUCET` (run `echo $EL_FAUCET`).

3. Deploy with your name, symbol and supply (in whole tokens):

   ```bash
   forge create src/Token.sol:Token --account dev --broadcast \
     --constructor-args "My Token" "MTK" 1000000
   ```

4. Check it (replace `0xYourToken` with the "Deployed to" address):

   ```bash
   cast call 0xYourToken "symbol()(string)"
   cast call 0xYourToken "balanceOf(address)(uint256)" $(cast wallet address --account dev)
   cast send 0xYourToken "transfer(address,uint256)" 0xFriend 5000000000000000000 --account dev
   ```

To see it in MetaMask: Import tokens, then paste the token address.

Keep this wallet for testing only. Never import a real wallet's key on a server.
