import { sourceUrl } from './sources.mjs';
import { validDate } from './calendar.mjs';

function official(value) {
  try { return sourceUrl(value); } catch { return null; }
}

function groupSources(sources, year, effectiveYear, scope) {
  const groups = new Map();
  for (const item of sources) {
    const url = official(item.url);
    if (!url) continue;
    const title = (item.title || '').normalize('NFKC').replace(/\s+/g, '');
    let kind;
    const annual = `国务院办公厅关于${year}年部分节假日安排的通知`;
    if (scope !== 'law' && title.includes(annual)) kind = 'annual';
    else if (scope !== 'law' && title.includes('国务院办公厅关于延长') && title.includes(`${year}年春节假期`)) kind = 'extension';
    else if (scope !== 'law' && title.includes(`${year}年`) && /关于(?:调整|更正|补充)|更正通知|补充通知/.test(title) && /假期|节假日|放假/.test(title)) kind = 'correction';
    else if (scope === 'law' && /国务院.*修改.*全国年节及纪念日放假办法/.test(title)) kind = 'law';
    if (!kind) continue;
    if (!groups.has(kind)) groups.set(kind, new Map());
    groups.get(kind).set(url.href, { url, title });
  }
  const rows = [];
  for (const [kind, docs] of groups) {
    const urls = [...docs.values()].map(item => item.url);
    const main = urls.filter(url => url.hostname === 'www.gov.cn' && !url.pathname.startsWith('/gongbao/'));
    const backups = urls.filter(url => url.hostname !== 'www.gov.cn' || url.pathname.startsWith('/gongbao/')).sort((a,b) => Number(b.pathname.startsWith('/gongbao/')) - Number(a.pathname.startsWith('/gongbao/')));
    for (const a of main.slice(0, 4)) for (const b of backups.slice(0, 3)) {
      rows.push([kind, kind === 'law' ? effectiveYear : year, null, a.href, b.href]);
    }
  }
  return rows;
}

export async function investigate(year, cutoff, { apiKey = process.env.DEEPSEEK_API_KEY, http = fetch, scope = 'schedule', effectiveYear, retry = false } = {}) {
  if (!apiKey) throw Error('DEEPSEEK_API_KEY is not configured');
  const intent = scope === 'law'
    ? `检索适用于目标年的《全国年节及纪念日放假办法》修订决定。规则生效年份为 ${effectiveYear}；搜索关键词使用“国务院 修改 全国年节及纪念日放假办法 ${effectiveYear - 1}”及“国务院公报 国务院令 全国年节及纪念日放假办法 ${effectiveYear - 1}”。`
    : `检索“国务院办公厅关于${year}年部分节假日安排的通知”正式发布页和“国务院公报 ${year}年部分节假日安排的通知”全文副本；再查该年的更正、延长、补充文件，同样需要官方全文副本。`;
  const prompt = `${scope === 'law' ? `只找法规，不搜索年度放假安排。法规生效年份 ${effectiveYear}。` : `目标公历年 ${year}；历史截止 ${cutoff}（含）。`}${intent} 针对中国大陆全体公民的全国性安排，使用联网搜索，优先中国政府网和国务院公报，不搜索代码仓库、日历项目或预测。尽量用一个工具调用同时执行多条查询，不要展开分析。${retry ? '本轮用不同关键词，并找国务院公报或政府网站全文转载备用。' : ''} 输出 JSON {"documents":[{"kind":"annual|extension|correction|law","year":${scope === 'law' ? effectiveYear : year},"published_at":"YYYY-MM-DD","primary":"https://...","secondary":"https://..."}]}；法规用生效年份，其他用目标年份。未查到的文件不输出。`;
  const response = await http('https://api.deepseek.com/responses', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(130_000),
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-flash', reasoning: { effort: retry ? 'low' : 'none' }, max_output_tokens: 3500,
      tools: [{ type: 'deepseek_web_search' }], input: prompt, stream: false }),
  });
  if (!response.ok) throw Error(`DeepSeek HTTP ${response.status}`);
  const body = await response.json();
  const calls = (body.output || []).filter(item => item.type === 'web_search_call' && item.status === 'completed');
  if (!calls.some(item => item.action?.type === 'search') || !(body.usage?.server_tool_use?.tool_search > 0)) throw Error(`No successful DeepSeek search in tool trace; response ${body.status ?? 'unknown'}`);
  const found = calls.flatMap(item => [...(item.action?.sources || []), ...(item.page ? [item.page] : [])]);
  const observed = new Set(found.map(item => official(item.url)?.href).filter(Boolean));
  const modelTexts = (body.output || []).filter(item => item.type === 'message').flatMap(item => item.content || []).filter(item => item.type === 'output_text');
  const answer = modelTexts.map(item => item.text).join('').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1');
  let proposals = [];
  try { proposals = JSON.parse(answer).documents || []; } catch { /* tool trace remains usable */ }
  const proposed = [];
  if (Array.isArray(proposals)) for (const doc of proposals.slice(0,12)) {
    if (!doc || typeof doc !== 'object') continue;
    const {kind, year: target, published_at, primary, secondary} = doc;
    if (!['annual','extension','correction','law'].includes(kind) || (scope === 'law') !== (kind === 'law') || !Number.isInteger(target) || (kind === 'law' ? target < effectiveYear : target !== year)) continue;
    let date = null;
    try { if (validDate(published_at)) date = published_at; } catch { /* use official publication metadata */ }
    if (date && date > cutoff) continue;
    const a = official(primary), b = official(secondary);
    if (a?.hostname !== 'www.gov.cn' || !b || a.href === b.href || !observed.has(a.href)) continue;
    proposed.push([kind,target,date,a.href,b.href]);
  }
  const documents = [...proposed, ...groupSources(found, year, effectiveYear, scope)].filter((row,i,all) => all.findIndex(r => r[0] === row[0] && r[3] === row[3] && r[4] === row[4]) === i);
  const trace = { year, cutoff, scope, request_id: body.id, model: body.model, status: body.status, searches: body.usage.server_tool_use.tool_search,
    official_tool_urls: [...observed], candidate_count: documents.length, usage: body.usage };
  return { documents, trace };
}

export async function searchOfficial(year, cutoff, {scope, effectiveYear, revision = false, apiKey = process.env.DEEPSEEK_API_KEY, http = fetch}) {
  if (!apiKey) throw Error('DEEPSEEK_API_KEY is not configured');
  const queries = scope === 'law' ? [
    `国务院关于修改 全国年节及纪念日放假办法 ${effectiveYear - 1} site:gov.cn`,
    `国务院公报 国务院令 全国年节及纪念日放假办法 ${effectiveYear - 1} ${effectiveYear} site:gov.cn`,
  ] : revision ? [
    `国务院办公厅 ${year}年 春节假期 延长 调整 site:gov.cn`,
    `国务院公报 ${year}年 春节 假期 延长 补充通知 site:gov.cn`,
  ] : [
    `国务院办公厅关于${year}年部分节假日安排的通知 site:gov.cn`,
    `国务院公报 ${year}年部分节假日安排的通知 site:gov.cn`,
  ];
  const results = (await Promise.all(queries.map(async query => {
    const response = await http('https://api.deepseek.com/v1/tools/search', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(40_000),
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, count: 15, need_content: false }),
    });
    if (!response.ok) throw Error(`DeepSeek Search API HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.results)) throw Error('Invalid DeepSeek Search API response');
    return body.results;
  }))).flat();
  const documents = groupSources(results, year, effectiveYear, scope);
  return {documents, trace: {year, cutoff, scope, engine: 'deepseek_search_api', searches: queries.length, candidate_count: documents.length,
    official_tool_urls: [...new Set(results.map(item => official(item.url)?.href).filter(Boolean))]}};
}
