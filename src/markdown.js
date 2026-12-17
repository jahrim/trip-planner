const escHtml = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function formatEmphasis(s) {
  return s
    .replace(/\*\*(?!\s)([^\n*]+?)(?<!\s)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?!\s)([^\n_]+?)(?<!\s)__(?=$|[^\w])/g, '$1<strong>$2</strong>')
    .replace(/~~(?!\s)([^\n~]+?)(?<!\s)~~/g, '<del>$1</del>')
    .replace(/(?<!\*)\*(?!\s)([^\n*]+?)(?<!\s)\*(?!\*)/g, '<em>$1</em>')
    .replace(/(^|[^\w])_(?!\s)([^\n_]+?)(?<!\s)_(?=$|[^\w])/g, '$1<em>$2</em>');
}

function formatInline(escaped) {
  const slots = [];
  const stash = (html) => {
    const id = `\u0000${slots.length}\u0000`;
    slots.push(html);
    return id;
  };
  let s = escaped;
  s = s.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${code}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()<>"]+|\([^\s()<>"]*\))+)\)/gi, (_, label, url) => {
    const href = url.replace(/&amp;/g, '&');
    return stash(`<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">${formatEmphasis(label)}</a>`);
  });
  s = s.replace(/\bhttps?:\/\/(?:[^\s()<>"'|]|\([^\s()<>"'|]*\))+/gi, (raw) => {
    const clean = raw.replace(/[.,;:!?]+$/, '');
    const trailing = raw.slice(clean.length);
    const href = clean.replace(/&amp;/g, '&');
    return stash(`<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">${clean}</a>`) + trailing;
  });
  s = s.replace(/\|\|((?:(?!\|\|)[^\n])*?\S(?:(?!\|\|)[^\n])*?)\|\|/g, (_, inner) =>
    stash(`<span class="md-secret" role="button" tabindex="0" aria-pressed="false" title="Click to reveal">${formatEmphasis(inner)}</span>`)
  );
  s = formatEmphasis(s);
  for (let pass = 0; pass < 3 && s.includes('\u0000'); pass++) {
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[+i] ?? '');
  }
  return s;
}

const expandMultilineSecrets = (s) =>
  s.replace(/`[^`\n]+`|\|\|([\s\S]+?)\|\|/g, (m, inner) =>
    inner && inner.includes('\n') ? inner.split('\n').map((l) => (l.trim() ? `||${l.trim()}||` : '')).join('\n') : m
  );

export const stripSecrets = (text, replacement = '') =>
  String(text ?? '').replace(/\|\|[\s\S]*?\|\|/g, replacement).replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

export function renderMarkdown(text) {
  const clean = String(text ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return '';
  const lines = expandMultilineSecrets(escHtml(clean)).split('\n');
  const out = [];
  let para = [], listTag = '', listItems = [], quoteLines = [];

  const flushPara = () => {
    if (para.length) { out.push(`<p>${para.map(formatInline).join('<br>')}</p>`); para = []; }
  };
  const flushList = () => {
    if (listTag) { out.push(`<${listTag}>${listItems.map((x) => `<li>${formatInline(x)}</li>`).join('')}</${listTag}>`); listTag = ''; listItems = []; }
  };
  const flushQuote = () => {
    if (quoteLines.length) { out.push(`<blockquote>${quoteLines.map(formatInline).join('<br>')}</blockquote>`); quoteLines = []; }
  };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (const line of lines) {
    if (!line.trim()) { flushAll(); continue; }
    const h = line.match(/^#{1,6}\s+(.+)$/);
    if (h) { flushAll(); out.push(`<p class="md-h">${formatInline(h[1])}</p>`); continue; }
    const ul = line.match(/^\s*[-*•]\s+(.+)$/);
    if (ul) {
      flushPara(); flushQuote();
      if (listTag !== 'ul') { flushList(); listTag = 'ul'; }
      listItems.push(ul[1]);
      continue;
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ol) {
      flushPara(); flushQuote();
      if (listTag !== 'ol') { flushList(); listTag = 'ol'; }
      listItems.push(ol[1]);
      continue;
    }
    const bq = line.match(/^&gt;\s?(.*)$/);
    if (bq) {
      flushPara(); flushList();
      quoteLines.push(bq[1]);
      continue;
    }
    flushList(); flushQuote();
    para.push(line);
  }
  flushAll();
  return out.join('');
}

export function renderMarkdownInline(text) {
  const clean = String(text ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return '';
  return expandMultilineSecrets(escHtml(clean))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const stripped = l
        .replace(/^#{1,6}\s+/, '')
        .replace(/^&gt;\s?/, '')
        .replace(/^[-*]\s+/, '• ');
      return formatInline(stripped);
    })
    .join('<br>');
}
