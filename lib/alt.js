// Alt text = one-sentence description + every line of text found in the image, so everything is indexed.
export function composeAlt(summary, ocrText) {
  const s = String(summary || '').trim();
  const t = String(ocrText || '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
  return t ? `${s}\nText in image:\n${t}` : s;
}
