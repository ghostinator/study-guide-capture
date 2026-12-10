const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KIND = { slide: 'Slide', screenshot: 'Screen capture', image: 'Figure' };

export function groupByPage(list) {
  const map = new Map();
  for (const it of list) {
    const k = it.pageUrl || 'unknown';
    if (!map.has(k)) map.set(k, { url: it.pageUrl, title: it.pageTitle, items: [] });
    map.get(k).items.push(it);
  }
  return [...map.values()];
}

export const fileBase = session => (session || 'study-guide').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'study-guide';

export function toMarkdown(session, list) {
  const out = [`# ${session}`, '', `_Generated ${new Date().toLocaleString()}_`, ''];
  const quote = t => t.split('\n').map(l => '> ' + l).join('\n');
  for (const g of groupByPage(list)) {
    out.push(`## ${g.title || g.url}`, '', `Source: <${g.url}>`, '');
    let lastHeading = '', lastTr = '';
    for (const it of g.items) {
      const hd = it.context?.heading || '';
      if (hd && hd !== lastHeading) { out.push(`### ${hd}`, ''); lastHeading = hd; }
      if (it.type === 'text') { out.push(quote(it.text), ''); if (it.kind === 'transcript') lastTr = it.text; continue; }
      out.push(`**${KIND[it.kind] || 'Figure'}:** ${(it.altText || '_alt text not generated_').replace(/\n/g, '  \n')}`, '');
      if (it.transcript) { out.push(it.transcript === lastTr ? '_Same narration as the previous capture._' : quote(it.transcript), ''); lastTr = it.transcript; }
      if (it.description) out.push(it.description, '');
      if (it.keyPoints?.length) out.push(...it.keyPoints.map(k => `- ${k}`), '');
      if (it.ocrText && !it.altSummary) out.push('<details><summary>Text in image</summary>', '', '```', it.ocrText, '```', '</details>', '');
    }
  }
  return out.join('\n');
}

export function toHtml(session, list) {
  const parts = [];
  for (const g of groupByPage(list)) {
    parts.push(`<section><h2>${esc(g.title || g.url)}</h2><p class="src"><a href="${esc(g.url)}">${esc(g.url)}</a></p>`);
    let lastHeading = '', lastTr = '';
    for (const it of g.items) {
      const hd = it.context?.heading || '';
      if (hd && hd !== lastHeading) { parts.push(`<h3>${esc(hd)}</h3>`); lastHeading = hd; }
      if (it.type === 'text') { parts.push(`<blockquote>${esc(it.text).replace(/\n/g, '<br>')}</blockquote>`); if (it.kind === 'transcript') lastTr = it.text; continue; }
      const sameTr = it.transcript && it.transcript === lastTr;
      if (it.transcript) lastTr = it.transcript;
      parts.push(`<figure><img src="${it.imageDataUrl}" alt="${esc(it.altText)}"><figcaption><strong>${esc(it.altText || 'Alt text not generated').replace(/\n/g, '<br>')}</strong>`
        + (sameTr ? '<p><em>Same narration as the previous capture.</em></p>' : '')
        + (it.transcript && !sameTr ? `<blockquote>${esc(it.transcript).replace(/\n/g, '<br>')}</blockquote>` : '')
        + (it.description ? `<p>${esc(it.description)}</p>` : '')
        + (it.keyPoints?.length ? `<ul>${it.keyPoints.map(k => `<li>${esc(k)}</li>`).join('')}</ul>` : '')
        + (it.ocrText && !it.altSummary ? `<details><summary>Text in image</summary><pre>${esc(it.ocrText)}</pre></details>` : '')
        + '</figcaption></figure>');
    }
    parts.push('</section>');
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(session)}</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#111}h2{border-bottom:1px solid #ddd;padding-bottom:.25rem;margin-top:2.5rem}.src{font-size:.85rem;color:#666;word-break:break-all}blockquote{border-left:4px solid #2563eb;margin:1rem 0;padding:.25rem 1rem;background:#f6f8fb}figure{margin:1.5rem 0}img{max-width:100%;border:1px solid #ddd;border-radius:6px}figcaption{font-size:.95rem}pre{white-space:pre-wrap;background:#f4f4f4;padding:.5rem}</style></head>
<body><h1>${esc(session)}</h1><p><em>Generated ${esc(new Date().toLocaleString())}</em></p>${parts.join('\n')}</body></html>`;
}

export async function download(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  try { await chrome.downloads.download({ url, filename: name, saveAs: true }); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
}
