// Elyde billing: SOL / USDC top-ups verified on-chain + hourly metering.
//
// Payment flow
//   1. POST /api/billing/quote   -> server locks a price for 10 min and returns a unique
//                                   "reference" public key + recent blockhash.
//   2. The browser builds the transfer (with the reference as a read-only account),
//      the user's wallet signs it, the browser sends it to /api/billing/submit.
//   3. The server broadcasts it on ITS cluster, waits for confirmation, then re-reads
//      the transaction from the chain and checks: success, reference present,
//      right recipient, right token, amount >= quoted. Only then credit is added.
//   Each quote and each transaction signature can be credited once.
//   A background loop re-checks pending payments if the browser disconnects.

import crypto from 'node:crypto';

export const USDC_MINTS = {
  devnet: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  'mainnet-beta': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
};
const DEFAULT_RPC = {
  devnet: 'https://api.devnet.solana.com',
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
};
const QUOTE_TTL_MS = 10 * 60 * 1000;
const LATE_GRACE_S = 5 * 60;
const MIN_TOPUP = 1;
const MAX_TOPUP = 500;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Encode(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of buf) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;

function httpError(status, code) {
  const err = new Error(code);
  err.status = status;
  return err;
}

export function createBilling({ db, saveDb, env, isSolanaAddress, log = console }) {
  /* ---------------------------------------------------------------- settings */

  db.settings ||= {};
  db.payments ||= {}; // quoteId -> payment
  db.ledger ||= []; // { id, userId, type: topup|usage|adjust, amount, at, ... }
  const s = db.settings;
  s.treasuryWallet ??= env('TREASURY_WALLET', '') || null;
  s.paymentCluster ??= env('PAYMENT_CLUSTER', 'devnet');
  s.rpcUrl ??= env('PAYMENT_RPC_URL', '') || null;
  s.hourlyRate ??= Number(env('HOURLY_RATE', 0.02));
  s.meteringEnabled ??= !/^(0|false|no|off)$/i.test(env('METERING', 'true'));
  s.billAdmins ??= /^(1|true|yes|on)$/i.test(env('BILL_ADMINS', 'false'));
  saveDb();

  const rpcUrl = () => s.rpcUrl || DEFAULT_RPC[s.paymentCluster] || DEFAULT_RPC.devnet;
  const usdcMint = () => USDC_MINTS[s.paymentCluster] || USDC_MINTS.devnet;

  function publicSettings() {
    return {
      treasuryWallet: s.treasuryWallet,
      paymentCluster: s.paymentCluster,
      rpcUrl: s.rpcUrl,
      hourlyRate: s.hourlyRate,
      meteringEnabled: s.meteringEnabled,
      billAdmins: s.billAdmins,
      usdcMint: usdcMint(),
    };
  }

  function updateSettings(body = {}) {
    // Validate everything first, then apply: a bad field never leaves settings half-changed.
    const next = {};
    if (body.treasuryWallet !== undefined) {
      const w = String(body.treasuryWallet || '').trim();
      if (w && !isSolanaAddress(w)) throw httpError(400, 'invalid_address');
      next.treasuryWallet = w || null;
    }
    if (body.paymentCluster !== undefined) {
      if (!['devnet', 'mainnet-beta'].includes(body.paymentCluster)) throw httpError(400, 'invalid_cluster');
      next.paymentCluster = body.paymentCluster;
    }
    if (body.rpcUrl !== undefined) {
      const u = String(body.rpcUrl || '').trim();
      const ok = /^https:\/\/\S+$/i.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/\S*)?$/i.test(u);
      if (u && !ok) throw httpError(400, 'invalid_rpc_url');
      next.rpcUrl = u || null;
    }
    if (body.hourlyRate !== undefined) {
      const r = Number(body.hourlyRate);
      if (!Number.isFinite(r) || r < 0 || r > 100) throw httpError(400, 'invalid_rate');
      next.hourlyRate = round4(r);
    }
    if (body.meteringEnabled !== undefined) next.meteringEnabled = Boolean(body.meteringEnabled);
    if (body.billAdmins !== undefined) next.billAdmins = Boolean(body.billAdmins);
    Object.assign(s, next);
    saveDb();
    return publicSettings();
  }

  /* ---------------------------------------------------------------- ledger */

  function addLedger(entry) {
    const row = { id: crypto.randomUUID(), at: new Date().toISOString(), ...entry };
    db.ledger.push(row);
    if (db.ledger.length > 20000) db.ledger.splice(0, db.ledger.length - 20000);
    return row;
  }

  function adjustCredit(user, amount, note, byUserId) {
    const before = user.credits || 0;
    user.credits = round4(before + amount);
    addLedger({ userId: user.id, type: 'adjust', amount: round4(amount), note: note || null, by: byUserId || null });
    saveDb();
  }

  /* ---------------------------------------------------------------- metering */

  const isBillable = (user) => s.meteringEnabled && s.hourlyRate > 0 && (user.role !== 'admin' || s.billAdmins);
  const canUseTerminal = (user) => !isBillable(user) || (user.credits || 0) > 0;

  /** Called every minute with the users that currently have at least one terminal open. */
  function meterTick(activeUsers, onOutOfCredit) {
    if (!s.meteringEnabled || s.hourlyRate <= 0) return;
    const perMinute = s.hourlyRate / 60;
    const day = new Date().toISOString().slice(0, 10);
    let changed = false;
    for (const user of activeUsers) {
      if (!isBillable(user)) continue;
      user.credits = round4(Math.max(0, (user.credits || 0) - perMinute));
      // one aggregated "usage" row per user per day
      let row = null;
      for (let i = db.ledger.length - 1; i >= 0 && i >= db.ledger.length - 500; i--) {
        const r = db.ledger[i];
        if (r.userId === user.id && r.type === 'usage' && r.day === day) { row = r; break; }
      }
      if (!row) row = addLedger({ userId: user.id, type: 'usage', day, amount: 0, minutes: 0 });
      row.amount = round4(row.amount - perMinute);
      row.minutes += 1;
      changed = true;
      if (user.credits <= 0) onOutOfCredit(user);
    }
    if (changed) saveDb();
  }

  /* ---------------------------------------------------------------- RPC */

  async function rpc(method, params = []) {
    const res = await fetch(rpcUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`rpc_http_${res.status}`);
    const data = await res.json();
    if (data.error) {
      const err = new Error(data.error.message || 'rpc_error');
      err.rpc = data.error;
      throw err;
    }
    return data.result;
  }

  /* ---------------------------------------------------------------- SOL price */

  let priceCache = { at: 0, usd: null, source: null };
  async function solPrice() {
    const fixed = Number(env('SOL_USD_PRICE', ''));
    if (fixed > 0) return { usd: fixed, source: 'fixed' };
    if (priceCache.usd && Date.now() - priceCache.at < 60000) return priceCache;
    const sources = [
      ['coingecko', 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', (j) => j?.solana?.usd],
      ['jupiter', 'https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112', (j) => j?.So11111111111111111111111111111111111111112?.usdPrice],
      ['coinbase', 'https://api.coinbase.com/v2/prices/SOL-USD/spot', (j) => Number(j?.data?.amount)],
    ];
    for (const [name, url, pick] of sources) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (!res.ok) continue;
        const usd = Number(pick(await res.json()));
        if (usd > 0) {
          priceCache = { at: Date.now(), usd, source: name };
          return priceCache;
        }
      } catch {}
    }
    throw httpError(503, 'price_unavailable');
  }

  /* ---------------------------------------------------------------- quotes */

  async function createQuote(user, { usd, token }) {
    if (!s.treasuryWallet) throw httpError(503, 'billing_not_configured');
    const amountUsd = round2(Number(usd));
    if (!Number.isFinite(amountUsd) || amountUsd < MIN_TOPUP || amountUsd > MAX_TOPUP) throw httpError(400, 'invalid_amount');
    if (!['SOL', 'USDC'].includes(token)) throw httpError(400, 'invalid_token');
    const open = Object.values(db.payments).filter((p) => p.userId === user.id && p.status === 'pending' && Date.parse(p.expiresAt) > Date.now());
    if (open.length >= 5) throw httpError(429, 'too_many_pending');

    let amount;
    let price = null;
    if (token === 'SOL') {
      price = await solPrice();
      amount = String(Math.ceil((amountUsd / price.usd) * 1e9)); // lamports
    } else {
      amount = String(Math.round(amountUsd * 1e6)); // USDC has 6 decimals
    }
    const { value: bh } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);

    const id = crypto.randomUUID();
    const reference = base58Encode(crypto.randomBytes(32));
    const payment = {
      id,
      userId: user.id,
      token,
      amountUsd,
      amount, // base units (lamports / USDC micro-units)
      solPriceUsd: price?.usd ?? null,
      recipient: s.treasuryWallet,
      mint: token === 'USDC' ? usdcMint() : null,
      cluster: s.paymentCluster,
      reference,
      status: 'pending',
      signature: null,
      payer: null,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
      creditedAt: null,
      error: null,
    };
    db.payments[id] = payment;
    saveDb();
    return { quote: publicPayment(payment), blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight };
  }

  const publicPayment = (p) => ({
    id: p.id,
    token: p.token,
    amountUsd: p.amountUsd,
    amount: p.amount,
    decimals: p.token === 'SOL' ? 9 : 6,
    recipient: p.recipient,
    mint: p.mint,
    cluster: p.cluster,
    reference: p.reference,
    status: p.status,
    signature: p.signature,
    expiresAt: p.expiresAt,
    createdAt: p.createdAt,
    creditedAt: p.creditedAt,
    error: p.error,
  });

  /* ---------------------------------------------------------------- verification */

  const keyOf = (k) => (typeof k === 'string' ? k : k?.pubkey);

  /** Returns { ok, reason, payer } after checking the on-chain transaction against the quote. */
  function checkTransaction(tx, payment) {
    if (!tx) return { ok: false, reason: 'not_found' };
    if (tx.meta?.err) return { ok: false, final: true, reason: 'transaction_failed' };
    const keys = (tx.transaction?.message?.accountKeys || []).map(keyOf);
    const loaded = [...(tx.meta?.loadedAddresses?.writable || []), ...(tx.meta?.loadedAddresses?.readonly || [])];
    const allKeys = [...keys, ...loaded];
    if (!allKeys.includes(payment.reference)) return { ok: false, final: true, reason: 'reference_missing' };
    if (tx.blockTime && tx.blockTime > Date.parse(payment.expiresAt) / 1000 + LATE_GRACE_S) {
      return { ok: false, final: true, reason: 'quote_expired' };
    }
    const payer = keys[0] || null;
    const expected = BigInt(payment.amount);

    if (payment.token === 'SOL') {
      const i = keys.indexOf(payment.recipient);
      if (i < 0) return { ok: false, final: true, reason: 'wrong_recipient' };
      const delta = BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]);
      if (delta < expected) return { ok: false, final: true, reason: 'amount_too_low' };
      return { ok: true, payer, received: delta.toString() };
    }

    const balance = (list) => {
      let total = 0n;
      for (const b of list || []) {
        if (b.mint === payment.mint && b.owner === payment.recipient) total += BigInt(b.uiTokenAmount?.amount || '0');
      }
      return total;
    };
    const delta = balance(tx.meta.postTokenBalances) - balance(tx.meta.preTokenBalances);
    if (delta <= 0n) return { ok: false, final: true, reason: 'wrong_recipient' };
    if (delta < expected) return { ok: false, final: true, reason: 'amount_too_low' };
    return { ok: true, payer, received: delta.toString() };
  }

  function signatureAlreadyUsed(signature, exceptId) {
    return Object.values(db.payments).some((p) => p.signature === signature && p.id !== exceptId && p.status === 'credited');
  }

  function credit(payment, user, check) {
    if (payment.status === 'credited') return;
    payment.status = 'credited';
    payment.creditedAt = new Date().toISOString();
    payment.payer = check.payer;
    payment.received = check.received;
    payment.error = null;
    if (user) {
      user.credits = round4((user.credits || 0) + payment.amountUsd);
      addLedger({
        userId: user.id,
        type: 'topup',
        amount: payment.amountUsd,
        token: payment.token,
        signature: payment.signature,
        cluster: payment.cluster,
        paymentId: payment.id,
      });
    }
    saveDb();
  }

  async function verifyPayment(payment, user) {
    if (payment.status === 'credited') return payment;
    if (!payment.signature) return payment;
    if (signatureAlreadyUsed(payment.signature, payment.id)) {
      payment.status = 'rejected';
      payment.error = 'signature_reused';
      saveDb();
      return payment;
    }
    const tx = await rpc('getTransaction', [payment.signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    const check = checkTransaction(tx, payment);
    if (check.ok) credit(payment, user, check);
    else if (check.final) {
      payment.status = 'rejected';
      payment.error = check.reason;
      saveDb();
    } else {
      payment.error = check.reason;
    }
    return payment;
  }

  async function waitForConfirmation(signature, timeoutMs = 60000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const { value } = await rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
      const st = value?.[0];
      if (st?.err) return 'failed';
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return 'confirmed';
      await new Promise((r) => setTimeout(r, 1500));
    }
    return 'timeout';
  }

  function getOwnedPayment(user, id) {
    const payment = db.payments[String(id || '')];
    if (!payment || payment.userId !== user.id) throw httpError(404, 'payment_not_found');
    return payment;
  }

  /** Browser sends the wallet-signed transaction; we broadcast it on the server's cluster. */
  async function submitPayment(user, { quoteId, transaction }) {
    const payment = getOwnedPayment(user, quoteId);
    if (payment.status === 'credited') return publicPayment(payment);
    if (payment.status !== 'pending') throw httpError(400, 'payment_closed');
    if (payment.signature) throw httpError(409, 'already_submitted');
    if (Date.parse(payment.expiresAt) < Date.now()) throw httpError(400, 'quote_expired');
    if (typeof transaction !== 'string' || transaction.length > 4000) throw httpError(400, 'invalid_transaction');

    let signature;
    try {
      signature = await rpc('sendTransaction', [transaction, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }]);
    } catch (err) {
      payment.error = 'send_failed';
      saveDb();
      const e = httpError(400, 'send_failed');
      e.detail = String(err.message || '').slice(0, 300);
      throw e;
    }
    payment.signature = signature;
    saveDb();

    const status = await waitForConfirmation(signature);
    if (status === 'failed') {
      payment.status = 'rejected';
      payment.error = 'transaction_failed';
      saveDb();
      return publicPayment(payment);
    }
    if (status === 'timeout') return publicPayment(payment); // background loop finishes the job
    await verifyPayment(payment, user);
    return publicPayment(payment);
  }

  /** Alternative path: the wallet broadcast the transaction itself and we got its signature. */
  async function confirmPayment(user, { quoteId, signature }) {
    const payment = getOwnedPayment(user, quoteId);
    if (payment.status === 'credited') return publicPayment(payment);
    if (payment.status !== 'pending') throw httpError(400, 'payment_closed');
    if (typeof signature !== 'string' || signature.length < 60 || signature.length > 100) throw httpError(400, 'invalid_signature');
    if (payment.signature && payment.signature !== signature) throw httpError(409, 'already_submitted');
    payment.signature = signature;
    saveDb();
    await verifyPayment(payment, user);
    return publicPayment(payment);
  }

  /* ---------------------------------------------------------------- background */

  let sweeping = false;
  async function sweep(getUser) {
    if (sweeping) return;
    sweeping = true;
    try {
      const now = Date.now();
      for (const p of Object.values(db.payments)) {
        if (p.status !== 'pending') continue;
        const expired = Date.parse(p.expiresAt) + LATE_GRACE_S * 1000 * 2 < now;
        if (p.signature) {
          try { await verifyPayment(p, getUser(p.userId)); } catch (err) { p.error = 'rpc_unreachable'; }
          if (p.status === 'pending' && Date.parse(p.expiresAt) + 60 * 60 * 1000 < now) {
            p.status = 'rejected';
            p.error = p.error || 'not_confirmed';
            saveDb();
          }
        } else if (expired) {
          p.status = 'expired';
          saveDb();
        }
      }
    } finally {
      sweeping = false;
    }
  }

  /* ---------------------------------------------------------------- views */

  function userSummary(user) {
    const rows = db.ledger.filter((r) => r.userId === user.id).slice(-40).reverse();
    const pending = Object.values(db.payments)
      .filter((p) => p.userId === user.id && p.status === 'pending' && p.signature)
      .map(publicPayment);
    const billable = isBillable(user);
    return {
      balance: round2(user.credits || 0),
      balanceExact: user.credits || 0,
      hourlyRate: s.hourlyRate,
      metered: billable,
      hoursLeft: billable && s.hourlyRate > 0 ? Math.floor((user.credits || 0) / s.hourlyRate) : null,
      canTopUp: Boolean(s.treasuryWallet),
      cluster: s.paymentCluster,
      usdcMint: usdcMint(),
      limits: { min: MIN_TOPUP, max: MAX_TOPUP },
      history: rows,
      pending,
    };
  }

  function adminSummary() {
    const payments = Object.values(db.payments)
      .filter((p) => p.status !== 'expired')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 50)
      .map((p) => ({ ...publicPayment(p), userId: p.userId, payer: p.payer }));
    const credited = Object.values(db.payments).filter((p) => p.status === 'credited');
    const byCluster = {};
    for (const p of credited) {
      byCluster[p.cluster] ||= { usd: 0, count: 0 };
      byCluster[p.cluster].usd = round2(byCluster[p.cluster].usd + p.amountUsd);
      byCluster[p.cluster].count += 1;
    }
    return { settings: publicSettings(), payments, revenue: byCluster };
  }

  return {
    publicSettings,
    updateSettings,
    adjustCredit,
    isBillable,
    canUseTerminal,
    meterTick,
    createQuote,
    submitPayment,
    confirmPayment,
    sweep,
    userSummary,
    adminSummary,
    solPrice,
    publicPayment,
  };
}
