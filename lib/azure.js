import { saveSettings } from './settings.js';

function origin(raw, label) {
  try { return new URL(String(raw || '').trim()).origin; }
  catch { throw new Error(`${label} endpoint is not a valid URL.`); }
}

async function fetchRetry(url, opts, tries = 4) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, opts);
    if (r.ok) return r;
    if ((r.status === 429 || r.status >= 500) && i < tries - 1) {
      const ra = Number(r.headers.get('retry-after'));
      const wait = (ra > 0 ? ra * 1000 : 1000 * 2 ** i) + Math.random() * 300;
      await new Promise(res => setTimeout(res, Math.min(wait, 30000)));
      continue;
    }
    let detail = '';
    try { const j = await r.json(); detail = j.error?.code ? `${j.error.code}: ${j.error.message}` : (j.error?.message || j.message || JSON.stringify(j)); }
    catch { try { detail = await r.text(); } catch { /* ignore */ } }
    const err = new Error(`${r.status} ${detail || r.statusText}`.slice(0, 400));
    err.status = r.status;
    throw err;
  }
}

// Azure AI Vision Image Analysis 4.0, Read (OCR) feature.
export async function ocr(s, blob) {
  const url = `${origin(s.visionEndpoint, 'Vision')}/computervision/imageanalysis:analyze?api-version=2024-02-01&features=read`;
  const r = await fetchRetry(url, {
    method: 'POST',
    headers: { 'Ocp-Apim-Subscription-Key': s.visionKey.trim(), 'Content-Type': 'application/octet-stream' },
    body: blob
  });
  const j = await r.json();
  return (j.readResult?.blocks || []).flatMap(b => (b.lines || []).map(l => l.text)).join('\n').trim();
}

// Accepts a bare endpoint, a Foundry or project URL, or a full Target URI copied from the portal.
function routes(s) {
  const raw = String(s.aoaiEndpoint || '').trim();
  if (!raw || !s.aoaiKey) throw new Error('Azure OpenAI is not configured. Open Settings.');
  let u;
  try { u = new URL(raw); } catch { throw new Error('Azure OpenAI endpoint is not a valid URL.'); }
  const fromUrl = u.pathname.match(/\/openai\/deployments\/([^/]+)/i);
  const dep = (s.aoaiDeployment || '').trim() || (fromUrl ? decodeURIComponent(fromUrl[1]) : '');
  if (!dep) throw new Error('Deployment name is missing. Open Settings.');
  const ver = (s.aoaiApiVersion || '').trim() || u.searchParams.get('api-version') || '2024-10-21';
  const list = [
    { name: 'v1', url: `${u.origin}/openai/v1/chat/completions`, model: dep },
    { name: 'deployments', url: `${u.origin}/openai/deployments/${encodeURIComponent(dep)}/chat/completions?api-version=${encodeURIComponent(ver)}` }
  ];
  if (/\.services\.ai\.azure\.com$/i.test(u.host)) {
    list.push({ name: 'foundry-models', url: `${u.origin}/models/chat/completions?api-version=2024-05-01-preview`, model: dep });
  }
  if (s.aoaiRoute) list.sort((a, b) => (b.name === s.aoaiRoute) - (a.name === s.aoaiRoute));
  return list;
}

async function chat(s, messages) {
  const tried = [];
  for (const route of routes(s)) {
    const body = { messages, response_format: { type: 'json_object' } };
    if (route.model) body.model = route.model;
    let r;
    try {
      r = await fetchRetry(route.url, {
        method: 'POST',
        headers: { 'api-key': s.aoaiKey.trim(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (e) {
      if (e.status === 404) { tried.push(`${route.name} → ${e.message} → ${route.url}`); continue; }
      throw new Error(`${route.name} route: ${e.message}`);
    }
    if (route.name !== s.aoaiRoute) saveSettings({ aoaiRoute: route.name }).catch(() => {});
    const j = await r.json();
    const choice = j.choices?.[0];
    const content = choice?.message?.content;
    if (!content) throw new Error(`Model returned no content. finish_reason: ${choice?.finish_reason || 'unknown'}`);
    try { return { data: JSON.parse(content), route: route.name }; }
    catch {
      const m = content.match(/\{[\s\S]*\}/);
      if (m) return { data: JSON.parse(m[0]), route: route.name };
      return { data: { text: content, alt_text: content.slice(0, 150), description: content, key_points: [] }, route: route.name };
    }
  }
  throw new Error(`404 on every route tried.\n${tried.join('\n')}\nCheck that the deployment name matches the name in the Deployments list, not the model name, and that the key belongs to this resource.`);
}

const image = dataUrl => ({ type: 'image_url', image_url: { url: dataUrl, detail: 'high' } });

// OCR through the model, used when Azure AI Vision is not configured.
export async function transcribe(s, dataUrl) {
  const { data } = await chat(s, [
    { role: 'system', content: 'You transcribe text from images exactly. Respond with one JSON object only.' },
    { role: 'user', content: [{ type: 'text', text: 'Transcribe all legible text in this image in reading order, preserving line breaks. Do not describe the image. Return JSON: {"text": "..."}. Use an empty string if there is no text.' }, image(dataUrl)] }
  ]);
  return String(data.text || '').trim();
}

// Alt text, description, and key points. Returns { data, route }.
export async function describe(s, dataUrl, ctx = {}) {
  // The extension appends all OCR text after this sentence, so the model only writes the description.
  const altRule = '- "alt_text": one sentence, max 150 characters, describing what the image shows and its purpose. Do not list the text in the image. Do not start with "Image of" or "Picture of".';
  const lines = [
    `Study focus: ${s.studyFocus || 'not specified'}`,
    `Page title: ${ctx.pageTitle || ''}`,
    `Section heading: ${ctx.heading || ''}`,
    `Figure caption: ${ctx.caption || ''}`,
    `Existing alt attribute on the page: ${ctx.pageAlt || ''}`,
    ctx.transcript ? `Narration transcript for this slide:\n"""\n${ctx.transcript.slice(0, 4000)}\n"""` : '',
    ctx.needOcr ? '' : `Text in the image from OCR:\n"""\n${(ctx.ocrText || '').slice(0, 6000)}\n"""`,
    ctx.ocrReviewed ? 'The OCR text was reviewed and corrected by the user. Treat its spelling and wording as correct.' : '',
    'Return a JSON object with these keys:',
    altRule,
    '- "description": 2 to 4 sentences explaining what the image conveys and why it matters for studying this topic. For diagrams and charts, explain the relationships, flow, or trend.',
    '- "key_points": array of 1 to 5 short study facts supported by the image, its text, or the narration. Do not invent facts.',
    ctx.needOcr ? '- "transcribed_text": all legible text in the image, preserving line breaks. Use an empty string if none.' : ''
  ].filter(Boolean).join('\n');
  return chat(s, [
    { role: 'system', content: 'You write accessible alt text and study notes for images a student captures while reviewing learning material. Respond with one JSON object only.' },
    { role: 'user', content: [{ type: 'text', text: lines }, image(dataUrl)] }
  ]);
}
