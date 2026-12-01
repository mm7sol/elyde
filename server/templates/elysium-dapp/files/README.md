# {{PROJECT_NAME}}

Static Elysium dApp, no build step and no library.

- `index.html` / `app.js` / `style.css`
- Connects MetaMask, Rabby or any EVM browser wallet
- Adds Elysium to the wallet and switches to it (testnet 99801 or mainnet 99901)
- Shows your HYPE balance and the latest block, signs a message
- Reads `number()` from a Counter you deployed with the *Smart contract (Foundry)* template

Open the **Preview** tab. Browser wallets often don't inject into iframes: if
"Connect wallet" finds nothing, click **Open** to run the page in its own tab.

Testnet HYPE is free: https://elysium.kinetiq.xyz/testnet-faucet

Ideas: add a "send HYPE" form, call `increment()` with `eth_sendTransaction`,
show the balance of a token you deployed with the *ERC-20 token* template.
