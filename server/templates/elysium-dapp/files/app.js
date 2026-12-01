// Elysium dApp: plain JavaScript, no build step, no library.
// Talks to the browser wallet (MetaMask, Rabby, …) through window.ethereum (EIP-1193).

const NETWORKS = {
  testnet: {
    chainId: 99801,
    chainName: 'Elysium Testnet',
    rpcUrls: ['https://testnet-rpc.elysium.kinetiq.xyz'],
    blockExplorerUrls: ['https://elysium.kinetiq.xyz/testnet-explorer'],
  },
  mainnet: {
    chainId: 99901,
    chainName: 'Elysium',
    rpcUrls: ['https://rpc.elysium.kinetiq.xyz'],
    blockExplorerUrls: ['https://elysium.kinetiq.xyz'],
  },
};

const $ = (id) => document.getElementById(id);
const log = (...parts) => {
  const line = `[${new Date().toLocaleTimeString()}] ${parts.join(' ')}`;
  $('log').textContent = `${line}\n${$('log').textContent}`;
};
const hex = (n) => '0x' + n.toString(16);
const net = () => NETWORKS[$('network').value];

let account = null;

function provider() {
  if (!window.ethereum) throw new Error('No browser wallet found. Install MetaMask or Rabby, or click Open to leave the Preview frame.');
  return window.ethereum;
}

async function onRightChain() {
  const id = await provider().request({ method: 'eth_chainId' });
  return Number(id) === net().chainId;
}

async function switchChain() {
  const n = net();
  try {
    await provider().request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex(n.chainId) }] });
  } catch (err) {
    if (err.code !== 4902) throw err; // 4902: the wallet doesn't know this chain yet
    await provider().request({
      method: 'wallet_addEthereumChain',
      params: [{ chainId: hex(n.chainId), chainName: n.chainName, rpcUrls: n.rpcUrls, blockExplorerUrls: n.blockExplorerUrls, nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 } }],
    });
  }
  log('Switched to', n.chainName);
}

function formatEth(wei) {
  const s = BigInt(wei).toString().padStart(19, '0');
  const whole = s.slice(0, -18);
  const frac = s.slice(-18).replace(/0+$/, '').slice(0, 6);
  return frac ? `${whole}.${frac}` : whole;
}

async function refresh() {
  if (!account) return;
  const right = await onRightChain();
  $('switch').hidden = right;
  $('account').hidden = !right;
  $('contract').hidden = !right;
  if (!right) {
    log('Your wallet is on another network. Click "Switch to Elysium".');
    return;
  }
  const [wei, block] = await Promise.all([
    provider().request({ method: 'eth_getBalance', params: [account, 'latest'] }),
    provider().request({ method: 'eth_blockNumber' }),
  ]);
  $('eth').textContent = formatEth(wei);
  $('block').textContent = Number(block).toLocaleString('en-US');
  $('explorer').href = `${net().blockExplorerUrls[0]}/address/${account}`;
  $('faucet').hidden = $('network').value !== 'testnet';
}

$('connect').addEventListener('click', async () => {
  try {
    [account] = await provider().request({ method: 'eth_requestAccounts' });
    $('address').textContent = account;
    $('connect').textContent = 'Connected';
    log('Connected', account);
    if (!(await onRightChain())) await switchChain();
    await refresh();
  } catch (err) {
    log('Error:', err.message);
  }
});

$('switch').addEventListener('click', async () => {
  try { await switchChain(); await refresh(); } catch (err) { log('Error:', err.message); }
});

$('refresh').addEventListener('click', () => refresh().catch((err) => log('Error:', err.message)));
$('network').addEventListener('change', () => refresh().catch((err) => log('Error:', err.message)));

$('sign').addEventListener('click', async () => {
  try {
    const message = `Hello from ${location.host || 'my dApp'} at ${new Date().toISOString()}`;
    const signature = await provider().request({ method: 'personal_sign', params: [message, account] });
    log('Signed:', signature.slice(0, 20) + '…');
  } catch (err) {
    log('Error:', err.message);
  }
});

$('read').addEventListener('click', async () => {
  const to = $('counter').value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return log('That is not a contract address (0x + 40 hex characters).');
  try {
    // 0x8381f58a = first 4 bytes of keccak256("number()")
    const result = await provider().request({ method: 'eth_call', params: [{ to, data: '0x8381f58a' }, 'latest'] });
    $('number').textContent = result === '0x' ? 'No contract at this address' : BigInt(result).toString();
    log('number() =', $('number').textContent);
  } catch (err) {
    log('Error:', err.message);
  }
});

if (window.ethereum) {
  window.ethereum.on?.('chainChanged', () => refresh().catch(() => {}));
  window.ethereum.on?.('accountsChanged', (accounts) => {
    account = accounts[0] || null;
    $('address').textContent = account || 'Not connected';
    refresh().catch(() => {});
  });
} else {
  log('No browser wallet detected here. Click Open to run this page in its own tab.');
}
