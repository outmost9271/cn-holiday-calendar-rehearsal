import { createHash } from 'node:crypto';

export const sha = text => createHash('sha256').update(text).digest('hex');
const hosts = new Set(['www.gov.cn', 'www.forestry.gov.cn', 'chinajob.mohrss.gov.cn', 'www.beijing.gov.cn']);
export function sourceUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.has(url.hostname)) throw Error('Source URL outside allowlist');
  url.hash = '';
  url.search = '';
  return url;
}

export function normalize(html) {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:p|h[1-6]|div|br|li|tr|article)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&(?:nbsp|ensp|emsp|thinsp|#160|#12288);/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : ' ')
    .split('\n').map(line => line.normalize('NFKC').replace(/\s+/g, '').trim()).filter(Boolean).join('\n');
}

export async function download(value) {
  let url = sourceUrl(value);
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'cn-holiday-calendar/1.0' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      url = sourceUrl(new URL(response.headers.get('location'), url));
      continue;
    }
    if (!response.ok || !/text\/html/i.test(response.headers.get('content-type') || '')) throw Error(`Official page unavailable (${response.status}): ${url}`);
    const chunks = []; let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 2_000_000) throw Error('Official page exceeds size budget');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const html = raw.toString('utf8');
    const title = normalize(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    // The main gov.cn template exposes a stable content marker. Archive policy
    // paragraphs only; alternative templates are subsequently filtered by the parser.
    const body = normalize(html.split(/id=["']UCAP-CONTENT["']/i).at(-1).split(/id=["']pagination["']/i)[0]);
    const metaDate = [...html.matchAll(/<meta\b[^>]*name=['"](?:firstpublishedtime|pubdate|publishdate)['"][^>]*content=['"](\d{4}-\d{2}-\d{2})/gi)].map(m => m[1]);
    const pathDate = url.pathname.match(/\/(\d{4}-\d{2})\/(\d{2})\//);
    return { url: String(url), title, body, published: metaDate[0] || (pathDate && `${pathDate[1]}-${pathDate[2]}`), rawSha256: sha(raw) };
  }
  throw Error('Too many source redirects');
}

export function evidenceText(source) {
  const paragraphs = source.body.split('\n');
  return [source.title, ...paragraphs.filter(line => /放假|调休|上班|假期|国务院办公厅|施行/.test(line) && line.length <= 900)].join('\n') + '\n';
}
