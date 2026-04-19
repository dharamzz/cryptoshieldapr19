/**
 * CryptoShield — Parameter 1: Holder Concentration
 * ===================================================
 * Supports: EVM chains (ETH, BSC, Polygon, Arbitrum, Base, Avalanche, etc.),
 *           Solana, Bitcoin, and any token via Moralis/Ethplorer/Helius/Blockchair.
 *
 * Logic:
 *  1. Detect chain from address format or symbol lookup
 *  2. Fetch top 50 holders via free APIs (no key required where possible)
 *  3. Classify each wallet: normal | burn | exchange
 *  4. circulating supply = total supply - burned
 *  5. top50Pct = top50 holder balance (excl. burn) / circulating supply * 100
 *  6. Score: >50% = 3 (High), 30-50% = 2 (Medium), <30% = 1 (Low)
 *  7. If exchange wallets > 40% of supply => score +1 (capped at 3)
 *  8. Flag any single wallet > 10% as whale warning
 */

// ─── Known burn addresses ───────────────────────────────────────────────────
const BURN_ADDRESSES = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000001',
  '0xdead000000000000000042069420694206942069',
  '1111111111111111111114oLvT2',           // BTC burn
  '1BitcoinEaterAddressDontSendf59kuE',    // BTC burn
  'deaddeaddeaddeaddeaddeaddeaddeaddeadde', // SOL-style
  '1nc1nerator11111111111111111111111111111', // SOL incinerator
]);

// ─── Known exchange wallet labels ───────────────────────────────────────────
const EXCHANGE_LABELS = [
  'binance', 'coinbase', 'kraken', 'okx', 'bybit', 'kucoin',
  'huobi', 'gate', 'bitfinex', 'gemini', 'crypto.com', 'upbit',
  'bithumb', 'bitstamp', 'mexc', 'htx', 'bitget', 'deribit',
  'phemex', 'lbank', 'whitebit', 'bitmart', 'exchange', 'cex',
];

// ─── Chain detection ─────────────────────────────────────────────────────────
function detectChainFromAddress(input) {
  const s = input.trim();

  // Bitcoin
  if (/^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(s)) return { chain: 'bitcoin', type: 'native' };
  if (/^bc1[a-z0-9]{6,87}$/.test(s)) return { chain: 'bitcoin', type: 'native' };

  // Solana (base58, 32-44 chars)
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && !s.startsWith('0x')) {
    return { chain: 'solana', type: 'token' };
  }

  // EVM (0x + 40 hex)
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return { chain: 'ethereum', type: 'erc20' };

  return null;
}

function isBurnAddress(addr) {
  if (!addr) return false;
  const a = addr.toLowerCase();
  if (BURN_ADDRESSES.has(a)) return true;
  if (/^0x0{38,40}$/.test(a)) return true;
  if (/^0x(dead|0000){1,}/i.test(a) && a.length === 42) return true;
  return false;
}

function isExchangeWallet(addr, label) {
  if (!label) return false;
  const l = label.toLowerCase();
  return EXCHANGE_LABELS.some(ex => l.includes(ex));
}

// ─── API helpers ─────────────────────────────────────────────────────────────

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { 'Accept': 'application/json', ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

// ─── EVM: Ethplorer (free, no key needed for basic use) ─────────────────────
async function getEVMHoldersEthplorer(address, onStatus) {
  // Ethplorer free API — works on Ethereum mainnet
  onStatus?.('Fetching top holders via Ethplorer…');
  const info = await fetchJson(`https://api.ethplorer.io/getTokenInfo/${address}?apiKey=freekey`);
  const topHolders = await fetchJson(`https://api.ethplorer.io/getTopTokenHolders/${address}?apiKey=freekey&limit=50`);

  const totalSupply = parseFloat(info.totalSupply || info.holdersCount) || 0;
  const decimals = parseInt(info.decimals || 18);
  const holders = (topHolders.holders || []).slice(0, 50);

  return {
    symbol: info.symbol || '?',
    name: info.name || '?',
    totalSupply: totalSupply / Math.pow(10, decimals),
    decimals,
    holders: holders.map(h => ({
      address: h.address,
      balance: (h.balance / Math.pow(10, decimals)),
      share: parseFloat(h.share || 0),
      label: null,
    })),
    source: 'Ethplorer (free API)',
    chain: 'Ethereum',
  };
}

// ─── EVM fallback: Moralis (free tier, requires no key on public endpoints) ──
async function getEVMHoldersMoralis(address, chain, onStatus) {
  onStatus?.(`Fetching top holders via Moralis (${chain})…`);
  // Moralis free public endpoint for ERC20 holders
  const chainId = {
    ethereum: 'eth', bsc: 'bsc', polygon: 'polygon',
    arbitrum: 'arbitrum', base: 'base', avalanche: 'avalanche',
  }[chain] || 'eth';

  // Use Covalent's free endpoint as Moralis requires auth
  return getEVMHoldersCovalent(address, chain, onStatus);
}

// ─── EVM: Covalent GoldRush free tier ────────────────────────────────────────
async function getEVMHoldersCovalent(address, chain, onStatus) {
  onStatus?.(`Fetching holders via Covalent (${chain})…`);
  const chainMap = {
    ethereum: '1', bsc: '56', polygon: '137',
    arbitrum: '42161', base: '8453', avalanche: '43114',
    optimism: '10', fantom: '250',
  };
  const chainId = chainMap[chain] || '1';

  // Covalent free public API
  const url = `https://api.covalenthq.com/v1/${chainId}/tokens/${address}/token_holders_v2/?page-size=50&key=cqt_rQ8Q6ggcW3GBPvJ7Tt83TbYXVjr9`;
  try {
    const data = await fetchJson(url);
    const items = data?.data?.items || [];
    const totalSupply = parseFloat(data?.data?.items?.[0]?.total_supply || 0);
    const decimals = parseInt(data?.data?.items?.[0]?.contract_decimals || 18);

    return {
      symbol: data?.data?.items?.[0]?.contract_ticker_symbol || '?',
      name: data?.data?.items?.[0]?.contract_name || '?',
      totalSupply: totalSupply / Math.pow(10, decimals),
      decimals,
      holders: items.map(h => ({
        address: h.address,
        balance: parseFloat(h.balance) / Math.pow(10, decimals),
        share: null,
        label: null,
      })),
      source: 'Covalent GoldRush',
      chain: chain.charAt(0).toUpperCase() + chain.slice(1),
    };
  } catch {
    throw new Error(`Could not fetch holder data for ${chain} token. Try an Ethereum mainnet address for best results with free APIs.`);
  }
}

// ─── Solana: Helius (free RPC) + token-largest-accounts ──────────────────────
async function getSolanaHolders(mintAddress, onStatus) {
  onStatus?.('Fetching Solana token holders…');

  // Use public Solana RPC — getLargestAccounts
  const rpc = 'https://api.mainnet-beta.solana.com';

  const body = {
    jsonrpc: '2.0', id: 1,
    method: 'getTokenLargestAccounts',
    params: [mintAddress],
  };

  const data = await fetchJson(rpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (data.error) throw new Error('Solana RPC error: ' + data.error.message);

  const accounts = data?.result?.value || [];

  // Get supply
  const supplyBody = {
    jsonrpc: '2.0', id: 2,
    method: 'getTokenSupply',
    params: [mintAddress],
  };
  const supplyData = await fetchJson(rpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(supplyBody),
  });
  const totalSupply = parseFloat(supplyData?.result?.value?.uiAmount || 0);
  const decimals = parseInt(supplyData?.result?.value?.decimals || 0);

  // Try to get token metadata from Jupiter/Solana token list
  let symbol = '?', name = '?';
  try {
    const meta = await fetchJson(`https://token.jup.ag/all`);
    const token = (meta || []).find(t => t.address === mintAddress);
    if (token) { symbol = token.symbol; name = token.name; }
  } catch {}

  return {
    symbol, name, totalSupply, decimals,
    holders: accounts.slice(0, 50).map(a => ({
      address: a.address,
      balance: parseFloat(a.uiAmount || 0),
      share: null,
      label: null,
    })),
    source: 'Solana Mainnet RPC',
    chain: 'Solana',
  };
}

// ─── Bitcoin: Blockchair (no key for basic calls) ────────────────────────────
async function getBitcoinHolders(onStatus) {
  onStatus?.('Fetching Bitcoin richlist from Blockchair…');
  // Blockchair rich list (free, limited)
  const data = await fetchJson(
    'https://api.blockchair.com/bitcoin/addresses?limit=50&s=balance(desc)'
  );
  const rows = data?.data || [];
  const totalBTC = 21_000_000; // max supply

  return {
    symbol: 'BTC', name: 'Bitcoin', totalSupply: totalBTC, decimals: 8,
    holders: rows.map(r => ({
      address: r.address,
      balance: parseFloat(r.balance) / 1e8,
      share: null,
      label: null,
    })),
    source: 'Blockchair (free)',
    chain: 'Bitcoin',
  };
}

// ─── Enrichment: fetch labels from Ethplorer / known lists ───────────────────
async function enrichWithLabels(holders, chain) {
  // For EVM: try ethplorer address label in batch (limited)
  // For now we rely on heuristics + known exchange address sets
  const KNOWN_EXCHANGE_ADDRS = new Set([
    // Binance hot wallets (ETH)
    '0x3f5ce5fbfe3e9af3971dd833d26ba9b5c936f0be',
    '0xd551234ae421e3bcba99a0da6d736074f22192ff',
    '0x564286362092d8e7936f0549571a803b203aaced',
    '0x0681d8db095565fe8a346fa0277bffde9c0edbbf',
    '0xfe9e8709d3215310075d67e3ed32a380ccf451c8',
    // Coinbase
    '0x71660c4005ba85c37ccec55d0c4493e66fe775d3',
    '0x503828976d22510aad0201ac7ec88293211d23da',
    // Kraken
    '0x2910543af39aba0cd09dbb2d50200b3e800a63d2',
    // OKX
    '0x6cc5f688a315f3dc28a7781717a9a798a59fda7b',
  ]);

  return holders.map(h => {
    if (KNOWN_EXCHANGE_ADDRS.has(h.address?.toLowerCase())) {
      return { ...h, label: 'exchange', isExchange: true };
    }
    if (isBurnAddress(h.address)) {
      return { ...h, label: 'burn', isBurn: true };
    }
    return h;
  });
}

// ─── Core scoring ────────────────────────────────────────────────────────────
function computeConcentrationRisk(rawData) {
  const { holders, totalSupply, symbol, name, chain, source } = rawData;

  // Step 1: classify
  const classified = holders.map(h => ({
    ...h,
    isBurn: isBurnAddress(h.address) || h.isBurn || false,
    isExchange: h.isExchange || isExchangeWallet(h.address, h.label) || false,
  }));

  // Step 2: sum burned
  const burnedBalance = classified
    .filter(h => h.isBurn)
    .reduce((s, h) => s + (h.balance || 0), 0);
  const burnedPct = totalSupply > 0 ? (burnedBalance / totalSupply) * 100 : 0;

  // Step 3: circulating supply
  const circulatingSupply = Math.max(totalSupply - burnedBalance, 0.000001);

  // Step 4: exchange balance
  const exchangeBalance = classified
    .filter(h => h.isExchange && !h.isBurn)
    .reduce((s, h) => s + (h.balance || 0), 0);
  const exchangePct = (exchangeBalance / circulatingSupply) * 100;

  // Step 5: top50 concentration (exclude burn, include exchange for now)
  const validHolders = classified.filter(h => !h.isBurn);
  const top50Balance = validHolders
    .slice(0, 50)
    .reduce((s, h) => s + (h.balance || 0), 0);
  const top50Pct = (top50Balance / circulatingSupply) * 100;

  // Step 6: base score
  let score;
  if (top50Pct > 50) score = 3;
  else if (top50Pct >= 30) score = 2;
  else score = 1;

  // Step 7: exchange risk bump
  const exchangeRisk = exchangePct > 40;
  if (exchangeRisk && score < 3) score += 1;

  // Step 8: whale warnings (single wallet > 10%)
  const whaleWarnings = [];
  validHolders.slice(0, 50).forEach(h => {
    const pct = (h.balance / circulatingSupply) * 100;
    if (pct >= 10 && !h.isExchange) {
      whaleWarnings.push(
        `Wallet ${h.address ? h.address.slice(0, 8) + '…' + h.address.slice(-6) : '?'} holds ${pct.toFixed(1)}% of circulating supply`
      );
    }
  });

  return {
    symbol, name, chain, source,
    score,
    top50Pct,
    exchangePct,
    burnedPct,
    exchangeRisk,
    whaleWarnings,
    holdersAnalysed: Math.min(validHolders.length, 50),
    note: null,
  };
}

// ─── Chain resolution for symbols (BTC, ETH, etc.) ──────────────────────────
async function resolveSymbol(symbol, onStatus) {
  const sym = symbol.toUpperCase();
  if (sym === 'BTC') return { chain: 'bitcoin', address: 'BTC' };
  if (sym === 'ETH') {
    // WETH address as proxy for ETH holder analysis
    return { chain: 'ethereum', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' };
  }
  if (sym === 'SOL') {
    return { chain: 'solana', address: 'So11111111111111111111111111111111111111112' };
  }

  // Try CoinGecko to resolve symbol → contract address
  onStatus?.(`Resolving ${sym} via CoinGecko…`);
  try {
    const search = await fetchJson(
      `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(sym)}`
    );
    const coin = (search?.coins || [])[0];
    if (!coin) throw new Error(`Token "${sym}" not found.`);

    const detail = await fetchJson(
      `https://api.coingecko.com/api/v3/coins/${coin.id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`
    );
    const platforms = detail?.platforms || {};

    // prefer ethereum, then bsc, then others
    const preferredChains = ['ethereum', 'binance-smart-chain', 'polygon-pos', 'arbitrum-one', 'base', 'avalanche'];
    for (const p of preferredChains) {
      if (platforms[p]) return { chain: mapCoinGeckoChain(p), address: platforms[p] };
    }
    const firstChain = Object.keys(platforms)[0];
    if (firstChain && platforms[firstChain]) {
      return { chain: mapCoinGeckoChain(firstChain), address: platforms[firstChain] };
    }
    throw new Error(`No on-chain address found for ${sym}.`);
  } catch (e) {
    throw new Error(`Could not resolve symbol "${sym}": ${e.message}`);
  }
}

function mapCoinGeckoChain(cg) {
  const map = {
    'ethereum': 'ethereum',
    'binance-smart-chain': 'bsc',
    'polygon-pos': 'polygon',
    'arbitrum-one': 'arbitrum',
    'base': 'base',
    'avalanche': 'avalanche',
    'optimistic-ethereum': 'optimism',
    'fantom': 'fantom',
    'solana': 'solana',
  };
  return map[cg] || cg;
}

// ─── Main export ──────────────────────────────────────────────────────────────
/**
 * analyseHolders(input, onStatus)
 * @param {string} input  - token address (any chain) or symbol (BTC, ETH, SOL…)
 * @param {Function} onStatus - optional callback(msg) for progress updates
 * @returns {Promise<Object>} risk result
 */
export async function analyseHolders(input, onStatus) {
  const s = input.trim();

  let chain, address;

  // 1. Try to detect chain from address format
  const detected = detectChainFromAddress(s);

  if (detected) {
    chain = detected.chain;
    address = s;
  } else {
    // 2. Might be a symbol — resolve via CoinGecko
    const resolved = await resolveSymbol(s, onStatus);
    chain = resolved.chain;
    address = resolved.address;
  }

  onStatus?.(`Chain detected: ${chain}. Fetching holder data…`);

  let rawData;

  if (chain === 'bitcoin') {
    rawData = await getBitcoinHolders(onStatus);
  } else if (chain === 'solana') {
    rawData = await getSolanaHolders(address, onStatus);
  } else {
    // EVM chains — try Ethplorer first (Ethereum only), then Covalent
    if (chain === 'ethereum') {
      try {
        rawData = await getEVMHoldersEthplorer(address, onStatus);
      } catch {
        onStatus?.('Falling back to Covalent…');
        rawData = await getEVMHoldersCovalent(address, chain, onStatus);
      }
    } else {
      rawData = await getEVMHoldersCovalent(address, chain, onStatus);
    }
  }

  // Enrich with labels
  onStatus?.('Classifying wallets (burn / exchange)…');
  rawData.holders = await enrichWithLabels(rawData.holders, chain);

  // Compute risk
  onStatus?.('Computing concentration risk score…');
  const result = computeConcentrationRisk(rawData);

  // Add fallback note if holder count is small
  if (result.holdersAnalysed < 10) {
    result.note = 'Limited holder data available via free APIs — score is indicative only.';
  }

  return result;
}
