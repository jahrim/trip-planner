export const COMMON_CURRENCIES = [
  { code: 'JPY', symbol: '¥', decimals: 0 },
  { code: 'CHF', symbol: 'CHF ', decimals: 2 },
  { code: 'EUR', symbol: '€', decimals: 2 },
  { code: 'USD', symbol: '$', decimals: 2 },
  { code: 'GBP', symbol: '£', decimals: 2 },
  { code: 'AUD', symbol: 'A$', decimals: 2 },
  { code: 'CAD', symbol: 'C$', decimals: 2 },
  { code: 'KRW', symbol: '₩', decimals: 0 },
];

const CURRENCY_META = new Map(COMMON_CURRENCIES.map((c) => [c.code, c]));

export const normalizeCurrency = (raw) =>
  String(raw || 'EUR').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'EUR';

export function getDefaultCurrency(expenses, fallback = 'EUR') {
  const counts = new Map();
  const latest = new Map();
  for (const e of expenses || []) {
    if (!e?.currency) continue;
    const code = normalizeCurrency(e.currency);
    counts.set(code, (counts.get(code) || 0) + 1);
    latest.set(code, Math.max(latest.get(code) || 0, Number(e.createdAt || 0)));
  }
  let best = fallback, bestCount = -1, bestTs = -1;
  for (const [code, count] of counts) {
    const ts = latest.get(code) || 0;
    if (count > bestCount || (count === bestCount && ts > bestTs)) {
      best = code; bestCount = count; bestTs = ts;
    }
  }
  return best;
}

export function formatMoney(amount, currency) {
  const code = normalizeCurrency(currency);
  const meta = CURRENCY_META.get(code);
  const num = Number(amount) || 0;
  const formatted = meta?.decimals === 0
    ? Math.round(num).toLocaleString('en-US')
    : Number.isInteger(num)
    ? num.toLocaleString('en-US')
    : num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return meta ? `${meta.symbol}${formatted}` : `${code} ${formatted}`;
}

export function summarizeExpenses(expenses) {
  const pairMap = new Map();
  for (const e of expenses || []) {
    if (!e || e.settled || !e.from || !e.to || e.from === e.to || !(Number(e.amount) > 0)) continue;
    const cur = normalizeCurrency(e.currency);
    const from = e.from.trim(), to = e.to.trim();
    const [a, b, sign] = from < to ? [from, to, 1] : [to, from, -1];
    const key = `${a}\0${b}\0${cur}`;
    pairMap.set(key, (pairMap.get(key) || 0) + sign * Number(e.amount));
  }

  const dirMap = new Map();
  for (const [key, net] of pairMap) {
    if (Math.abs(net) < 1e-6) continue;
    const [a, b, currency] = key.split('\0');
    const [from, to] = net > 0 ? [a, b] : [b, a];
    const dirKey = `${from}\0${to}`;
    if (!dirMap.has(dirKey)) dirMap.set(dirKey, { from, to, amounts: [] });
    dirMap.get(dirKey).amounts.push({ currency, amount: Math.abs(net) });
  }

  return [...dirMap.values()]
    .map((entry) => ({ ...entry, amounts: entry.amounts.sort((x, y) => x.currency.localeCompare(y.currency)) }))
    .sort((x, y) => x.from.localeCompare(y.from, undefined, { sensitivity: 'base' }) ||
      x.to.localeCompare(y.to, undefined, { sensitivity: 'base' }));
}
