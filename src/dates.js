const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_RE = Object.keys(MONTH_MAP).sort((a, b) => b.length - a.length).join('|');
const ISO_RE = /(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/g;
const MDY_RE = new RegExp(`\\b(${MONTH_RE})\\.?[\\s-]+(\\d{1,2})(?:st|nd|rd|th)?(?:(?:,\\s*|\\s+)(\\d{4}))?\\b`, 'gi');
const DMY_RE = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s-]+(${MONTH_RE})\\.?(?:(?:,\\s*|[\\s-]+)(\\d{4}))?\\b`, 'gi');
const DOT_RE = /(?<![\d:$€£¥a-zA-Z])(\d{1,2})\.(\d{1,2})(?:\.(\d{2}|\d{4}))?(?![\d:a-zA-Z])/g;
const SEP_RE = /(?<![\d:/-])(\d{1,2})([/-])(\d{1,2})(?:\2(\d{2}|\d{4}))?(?![\d:/-])/g;
const DOT_SKIP_PREFIX_RE = /(?:\b(?:day|days|part|stop|step|v|ver)\s+|[$€£¥])$/i;

function localePrefersDayFirst() {
  try {
    const parts = new Intl.DateTimeFormat().formatToParts(new Date(2026, 0, 25));
    const d = parts.findIndex((p) => p.type === 'day');
    const m = parts.findIndex((p) => p.type === 'month');
    if (d >= 0 && m >= 0) return d < m;
  } catch {}
  return true;
}

const normYear = (raw) => (!raw ? null : raw.length === 2 ? 2000 + parseInt(raw, 10) : parseInt(raw, 10));

function isValidDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(year ?? 2024, month - 1, day);
  return dt.getMonth() === month - 1 && dt.getDate() === day;
}

function extractDates(name, dayFirst = localePrefersDayFirst()) {
  const text = String(name || '');
  if (!text.trim()) return [];
  const found = [];
  const add = (year, month, day) => { if (isValidDate(year, month, day)) found.push({ year, month, day }); };

  for (const m of text.matchAll(ISO_RE)) add(+m[1], +m[2], +m[3]);
  for (const m of text.matchAll(MDY_RE)) add(normYear(m[3]), MONTH_MAP[m[1].toLowerCase()], +m[2]);
  for (const m of text.matchAll(DMY_RE)) add(normYear(m[3]), MONTH_MAP[m[2].toLowerCase()], +m[1]);
  if (!found.length) {
    for (const m of text.matchAll(DOT_RE)) {
      if (!m[3] && DOT_SKIP_PREFIX_RE.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
      const [a, b] = [+m[1], +m[2]];
      add(normYear(m[3]), a <= 12 && b > 12 ? a : b, a <= 12 && b > 12 ? b : a);
    }
    for (const m of text.matchAll(SEP_RE)) {
      if (m[2] === '-' && !m[4]) continue;
      const [a, b] = [+m[1], +m[3]];
      const useDmy = a > 12 && b <= 12 ? true : b > 12 && a <= 12 ? false : dayFirst;
      add(normYear(m[4]), useDmy ? b : a, useDmy ? a : b);
    }
  }
  return found;
}

export function getGroupDayDelta(name, now = new Date(), { dayFirst = localePrefersDayFirst() } = {}) {
  const dates = extractDates(name, dayFirst);
  if (!dates.length) return null;
  const { year, month, day } = dates[0];
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = (y) => Math.round((Date.UTC(y, month - 1, day) - todayUtc) / 86400000);
  if (year !== null) return diff(year);
  return [-1, 0, 1].map((o) => diff(now.getFullYear() + o)).reduce((best, d) => (Math.abs(d) < Math.abs(best) ? d : best));
}

export function isGroupForToday(name, now = new Date(), { dayFirst = localePrefersDayFirst() } = {}) {
  const m = now.getMonth() + 1, d = now.getDate(), y = now.getFullYear();
  return extractDates(name, dayFirst).some((dt) => dt.month === m && dt.day === d && (dt.year === null || dt.year === y));
}
