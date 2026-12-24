import Anthropic from '@anthropic-ai/sdk';
import dns from 'dns/promises';
import net from 'net';
import { docs, mutate, readState, findRace, Race } from './trainingStore';

/**
 * Finds a race's logo on the web for the LFG tool.
 *
 * First the race's Wikipedia infobox logo (right for well-known races). If
 * there is none, Claude (web search + web fetch) proposes image URLs; the server then
 * downloads them itself, and keeps the first that is genuinely an image. The
 * bytes are stored in LfgDocument "logo:<raceId>" so the page never hotlinks.
 *
 * Note: the server pins @anthropic-ai/sdk 0.30, which predates the server-tool
 * and output_config types, so those request fields are passed through untyped.
 */

const MODEL = 'claude-opus-5-5';
const MAX_BYTES = 3 * 1024 * 1024;
const UA = 'LFG-logo-fetcher/1.0';
const STALE_SEARCH_MS = 5 * 60 * 1000;

interface Candidate { imageUrl: string; pageUrl?: string }

function prompt(race: Race): string {
  const year = race.raceDate.slice(0, 4);
  return [
    `Find the official logo for this running race: "${race.name}" ${year}${race.location ? `, ${race.location}` : ''}.`,
    '',
    'I need DIRECT URLs to image files (PNG, SVG, JPG or WebP), not web pages.',
    'Prefer, in order: a transparent PNG or SVG of the race\'s own logo or wordmark from the official race website;',
    'the race logo on Wikipedia / Wikimedia Commons (upload.wikimedia.org file URLs); other reputable sources.',
    "Organizers often run several events: use the logo of THIS race (the one runners see on its bib and finish line), from this race's own website,",
    "not the organizing company's corporate logo, a sponsor-only logo, a generic site logo, photos of runners, social banners, favicons or tiny icons.",
    'Prefer the full-colour or dark version made for light backgrounds over a white / reversed version.',
    'Use web_fetch on the official race website to read its HTML and find the actual logo <img> or SVG src.',
    'Only give image URLs that appeared verbatim in a page you fetched or in search results. Never construct or guess a URL or file path.',
    'For every candidate, pageUrl must be the page where that image appears (for the official logo, the official race homepage).',
    '',
    'Reply with ONLY this JSON and nothing else, up to 5 candidates, best first:',
    '{"candidates":[{"imageUrl":"https://...","pageUrl":"https://..."}]}',
  ].join('\n');
}

async function askClaude(race: Race): Promise<Candidate[]> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const messages: any[] = [{ role: 'user', content: prompt(race) }];
  let response: any;

  // Server-tool turns can pause; send the paused turn back so it continues.
  for (let i = 0; i < 4; i++) {
    response = await client.messages.create(
      {
        model: MODEL,
        max_tokens: 16000,
        messages,
        tools: [
          { type: 'web_search_20260209', name: 'web_search', max_uses: 5 },
          { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 4 },
        ],
        output_config: { effort: 'low' },
        // Server-side refusal fallback: re-runs on another model if declined.
        fallbacks: 'default',
      } as any,
      { headers: { 'anthropic-beta': 'server-side-fallback-2026-07-01' } },
    );
    if (response.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: response.content });
  }

  if (response.stop_reason === 'refusal') throw new Error('Logo search was declined');
  const text = (response.content as any[])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');
  const match = text.match(/\{[\s\S]*"candidates"[\s\S]*\}/);
  if (!match) throw new Error('No candidates in response');
  const parsed = JSON.parse(match[0]);
  return (Array.isArray(parsed.candidates) ? parsed.candidates : [])
    .filter((c: any) => c && typeof c.imageUrl === 'string')
    .slice(0, 5);
}

// ─── Safe download ────────────────────────────────────────────────────────────

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd')
    || v6.startsWith('fe80') || v6.startsWith('::ffff:');
}

/** Only public https hosts — the URL came from the open web via the model. */
async function assertPublicHttps(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('not https');
  const host = url.hostname;
  if (host === 'localhost' || host.endsWith('.internal') || host.endsWith('.local')) throw new Error('private host');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (addrs.some(a => isPrivateIp(a.address))) throw new Error('private address');
  return url;
}

function sniff(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  const head = buf.toString('utf8', 0, Math.min(buf.length, 2048)).toLowerCase();
  if (head.includes('<svg')) return 'image/svg+xml';
  return null;
}

/** GET a public https URL, following redirects by hand so every hop is checked. */
async function safeGet(raw: string, accept: string): Promise<{ url: URL; buf: Buffer }> {
  let url = await assertPublicHttps(raw);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, Accept: accept },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = await assertPublicHttps(new URL(res.headers.get('location')!, url).toString());
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw new Error('too large');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('too large');
    return { url, buf };
  }
  throw new Error('too many redirects');
}

async function download(raw: string): Promise<{ mime: string; buf: Buffer }> {
  const { buf } = await safeGet(raw, 'image/*');
  if (buf.length < 200) throw new Error('too small');
  const mime = sniff(buf);
  if (!mime) throw new Error('not an image');
  return { mime, buf };
}

/**
 * A Wikimedia file URL the model got slightly wrong (bad thumb size, wrong
 * hash path) can still name a real file: look it up through the MediaWiki API.
 */
async function resolveWikimedia(raw: string): Promise<string[]> {
  const u = new URL(raw);
  if (u.hostname !== 'upload.wikimedia.org') return [];
  const parts = u.pathname.split('/').filter(Boolean); // wikipedia/<wiki>/(thumb/)?h/hh/File(/NNNpx-File)?
  const wiki = parts[1];
  const name = decodeURIComponent(parts[2] === 'thumb' ? parts[5] : parts[4] || '');
  if (!name) return [];
  const hosts = wiki === 'commons' ? ['commons.wikimedia.org'] : ['en.wikipedia.org', 'commons.wikimedia.org'];
  for (const host of hosts) {
    const api = `https://${host}/w/api.php?action=query&format=json&prop=imageinfo&iiprop=url&iiurlwidth=500&titles=${encodeURIComponent('File:' + name)}`;
    try {
      const { buf } = await safeGet(api, 'application/json');
      const pages = JSON.parse(buf.toString('utf8'))?.query?.pages || {};
      for (const p of Object.values<any>(pages)) {
        const info = p?.imageinfo?.[0];
        if (info) return [info.thumburl, info.url].filter(Boolean);
      }
    } catch { /* try next host */ }
  }
  return [];
}

/** Pull likely logo images out of a page's own HTML: logo <img>s, then og:image, then the touch icon. */
async function scrapePage(raw: string): Promise<string[]> {
  const { url, buf } = await safeGet(raw, 'text/html');
  const html = buf.toString('utf8');
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'))?.[1];
  const logos: string[] = [], og: string[] = [], icons: string[] = [];
  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    if (/logo/i.test(tag)) { const src = attr(tag, 'src'); if (src) logos.push(src); }
  }
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if (/property\s*=\s*["']og:image["']/i.test(tag)) { const c = attr(tag, 'content'); if (c) og.push(c); }
  }
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    if (/rel\s*=\s*["']apple-touch-icon/i.test(tag)) { const h = attr(tag, 'href'); if (h) icons.push(h); }
  }
  const out: string[] = [];
  for (const src of [...logos, ...og, ...icons]) {
    if (src.startsWith('data:')) continue;
    try { const abs = new URL(src.replace(/&amp;/g, '&'), url).toString(); if (!out.includes(abs)) out.push(abs); } catch { /* skip */ }
  }
  return out.slice(0, 6);
}

// ─── Wikipedia (first try: deterministic, and right for well-known races) ─────

const WIKI = 'https://en.wikipedia.org/w/api.php?format=json&';
const FILLER = new Set(['marathon', 'half', 'race', 'run', 'the', 'and', 'annual', 'city', 'international']);

async function wikiJson(query: string): Promise<any> {
  const { buf } = await safeGet(WIKI + query, 'application/json');
  return JSON.parse(buf.toString('utf8'));
}

/** The infobox logo of the race's Wikipedia article, as image URLs (500px render first). */
async function wikipediaLogo(race: Race): Promise<{ urls: string[]; pageUrl: string } | null> {
  const year = race.raceDate.slice(0, 4);
  const search = await wikiJson(`action=query&list=search&srlimit=3&srsearch=${encodeURIComponent(race.name)}`);
  // Only trust an article whose title shares the race name's distinctive words.
  const words = race.name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2 && !FILLER.has(w) && w !== year);
  const hit = (search?.query?.search || []).find((r: any) => {
    const t = String(r.title).toLowerCase();
    return words.length > 0 && words.filter(w => t.includes(w)).length >= Math.ceil(words.length / 2);
  });
  if (!hit) return null;
  const parsed = await wikiJson(`action=parse&prop=wikitext&section=0&redirects=1&page=${encodeURIComponent(hit.title)}`);
  const text: string = parsed?.parse?.wikitext?.['*'] || '';
  // Infobox line such as "| logo = Foo logo.svg" or "| image = [[File:Foo.png|200px]]".
  const field = (name: string) => text.match(new RegExp(String.raw`\|\s*${name}\s*=\s*(?:\[\[)?(?:File:|Image:)?([^\n|\]]+?\.(?:png|svg|jpe?g|webp|gif))`, 'i'))?.[1]?.trim();
  const logo = field('logo');
  const image = field('image');
  const file = logo || (image && /logo/i.test(image) ? image : undefined);
  if (!file) return null;
  const info = await wikiJson(`action=query&prop=imageinfo&iiprop=url&iiurlwidth=500&titles=${encodeURIComponent('File:' + file)}`);
  for (const pg of Object.values<any>(info?.query?.pages || {})) {
    const ii = pg?.imageinfo?.[0];
    if (ii) return { urls: [ii.thumburl, ii.url].filter(Boolean), pageUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}` };
  }
  return null;
}

/** For SVGs: is every colour light (a "white" logo meant for dark backgrounds)? */
function svgInk(buf: Buffer): 'light' | 'dark' {
  const svg = buf.toString('utf8');
  const colours = svg.match(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|\b(?:white|black)\b|rgba?\([^)]*\)/gi) || [];
  const lum = (c: string): number | null => {
    c = c.toLowerCase();
    if (c === 'white') return 1;
    if (c === 'black') return 0;
    let r: number, g: number, b: number;
    if (c.startsWith('#')) {
      const h = c.length === 4 ? c.slice(1).split('').map(x => x + x).join('') : c.slice(1);
      [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    } else {
      const n = c.match(/[\d.]+/g)?.map(Number) || [];
      if (n.length < 3) return null;
      [r, g, b] = n;
    }
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  };
  const values = colours.map(lum).filter((v): v is number => v != null);
  // No colours at all means the default fill, which is black.
  return values.length && values.every(v => v > 0.85) ? 'light' : 'dark';
}

async function saveLogo(raceId: string, imageUrl: string, pageUrl: string | undefined, mime: string, buf: Buffer) {
  const ink = mime === 'image/svg+xml' ? svgInk(buf) : 'dark';
  await docs.set(`logo:${raceId}`, { mime, base64: buf.toString('base64') });
  await mutate(st => {
    const r = findRace(st, raceId);
    if (r) r.logo = { status: 'found', imageUrl, pageUrl, ink, updatedAt: new Date().toISOString() };
  });
}

/** Every URL worth trying for one candidate, best first. */
async function* urlsFor(c: Candidate): AsyncGenerator<string> {
  yield c.imageUrl;
  try { for (const u of await resolveWikimedia(c.imageUrl)) yield u; } catch { /* not wikimedia */ }
  if (c.pageUrl) {
    try { for (const u of await scrapePage(c.pageUrl)) yield u; }
    catch (err: any) { console.log(`[lfg] couldn't read page (${err.message}): ${c.pageUrl}`); }
  }
}

// ─── Orchestration ────────────────────────────────────────────────────────────

const running = new Set<string>();

async function run(raceId: string): Promise<void> {
  if (running.has(raceId)) return;
  running.add(raceId);
  try {
    const s = await readState();
    const race = findRace(s, raceId);
    if (!race) return;
    try {
      const wiki = await wikipediaLogo(race);
      for (const imageUrl of wiki?.urls || []) {
        try {
          const { mime, buf } = await download(imageUrl);
          await saveLogo(raceId, imageUrl, wiki!.pageUrl, mime, buf);
          console.log(`[lfg] logo found on Wikipedia for "${race.name}": ${imageUrl}`);
          return;
        } catch (err: any) {
          console.log(`[lfg] Wikipedia logo rejected (${err.message}): ${imageUrl}`);
        }
      }
    } catch (err: any) {
      console.log(`[lfg] Wikipedia lookup failed (${err.message})`);
    }

    // Not on Wikipedia (smaller races): ask Claude to search the web.
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('no ANTHROPIC_API_KEY for web search');
    const candidates = await askClaude(race);
    console.log(`[lfg] logo candidates for "${race.name}":`, JSON.stringify(candidates));
    const tried = new Set<string>();
    for (const c of candidates) {
      for await (const imageUrl of urlsFor(c)) {
        if (tried.has(imageUrl) || tried.size >= 20) continue;
        tried.add(imageUrl);
        try {
          const { mime, buf } = await download(imageUrl);
          await saveLogo(raceId, imageUrl, c.pageUrl, mime, buf);
          console.log(`[lfg] logo found for "${race.name}": ${imageUrl}`);
          return;
        } catch (err: any) {
          console.log(`[lfg] logo candidate rejected (${err.message}): ${imageUrl}`);
        }
      }
    }
    throw new Error('no usable candidate');
  } catch (err: any) {
    console.log(`[lfg] logo search failed for ${raceId}: ${err.message}`);
    await mutate(st => {
      const r = findRace(st, raceId);
      if (r && r.logo.status === 'searching') r.logo = { status: 'failed', updatedAt: new Date().toISOString() };
    }).catch(() => undefined);
  } finally {
    running.delete(raceId);
  }
}

/** Mark the race as searching and kick off a background search. */
export async function startLogoSearch(raceId: string): Promise<void> {
  await mutate(st => {
    const r = findRace(st, raceId);
    if (r) r.logo = { status: 'searching', updatedAt: new Date().toISOString() };
  });
  void run(raceId);
}

/** A "searching" status left behind by a restart is treated as not searched. */
export function needsAutoSearch(race: Race): boolean {
  if (race.logo.status === 'none') return true;
  return race.logo.status === 'searching' && !running.has(race.id)
    && Date.now() - Date.parse(race.logo.updatedAt) > STALE_SEARCH_MS;
}
