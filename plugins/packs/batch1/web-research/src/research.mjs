// Pure input transformations. No network, browser, file or credential access.
export function queryPlan({terms, domains = [], exclude = [], filetype, after, before}, signal) {
  signal?.throwIfAborted();
  if (!Array.isArray(terms) || !terms.length || terms.length > 8) throw Error('terms: expected 1..8 terms');
  const quote = value => {
    if (typeof value !== 'string' || !value.trim() || value.length > 120 || /[\r\n\0]/.test(value)) throw Error('Invalid query term');
    return '"' + value.replaceAll('"', ' ').trim() + '"';
  };
  const sites = domains.map(d => {
    if (typeof d !== 'string' || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(d)) throw Error('Invalid public domain');
    return 'site:' + d.toLowerCase();
  });
  if (domains.length > 6 || exclude.length > 8) throw Error('Too many filters');
  const dates = {after, before};
  for (const value of Object.values(dates)) {
    if (value === undefined) continue;
    const instant = Date.parse(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== value) {
      throw Error('Use a valid calendar date in YYYY-MM-DD format');
    }
  }
  if (after && before && after >= before) throw Error('after must precede before');
  if (filetype && !['pdf', 'html', 'txt'].includes(filetype)) throw Error('Unsupported filetype');
  const base = terms.map(quote).join(' ');
  const filters = [...exclude.map(x => '-' + quote(x)), ...(filetype ? ['filetype:' + filetype] : []), ...Object.entries(dates).filter(([,v]) => v).map(([k,v]) => k + ':' + v)];
  return {queries: (sites.length ? sites : ['']).map(site => [base, site, ...filters].filter(Boolean).join(' ')), providerNote: 'Operators are suggestions. Verify actual provider support and returned dates; this tool performs no search.'};
}

export function sourceTable({sources}, signal) {
  if (!Array.isArray(sources) || sources.length > 12) throw Error('sources: expected at most 12 records');
  const rows = [], byUrl = new Map(), duplicates = [];
  for (const record of sources) {
    signal?.throwIfAborted();
    const url = new URL(record.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 2000) throw Error('Source must be an HTTP(S) URL without credentials');
    // Fragments and well-defined tracking fields do not change source identity.
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key) || ['fbclid','gclid'].includes(key.toLowerCase())) url.searchParams.delete(key);
    url.searchParams.sort();
    const canonicalUrl = url.href;
    if (typeof record.title !== 'string' || !record.title.trim() || record.title.length > 200) throw Error('Source title required');
    const timestamp = typeof record.retrievedAt === 'string' && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(record.retrievedAt);
    if (!timestamp || !Number.isFinite(Date.parse(record.retrievedAt)) || new Date(timestamp[1]).toISOString().slice(0,10) !== timestamp[1] || Number(timestamp[2]) > 23 || Number(timestamp[3]) > 59 || Number(timestamp[4]) > 59) throw Error('Use the actual retrieval time with timezone and a valid calendar date');
    const tags = [...new Set(record.tags ?? [])];
    if (tags.length > 8 || tags.some(t => typeof t !== 'string' || t.length > 40)) throw Error('Invalid tags');
    const item = {canonicalUrl, title: record.title, retrievedAt: record.retrievedAt, tags, provenance: [{url: record.url, retrievedAt: record.retrievedAt}]};
    const prior = byUrl.get(canonicalUrl);
    if (prior) {
      prior.provenance.push(...item.provenance); prior.tags = [...new Set([...prior.tags,...tags])];
      duplicates.push({url: record.url, canonicalUrl});
    } else {byUrl.set(canonicalUrl, item); rows.push(item);}
  }
  return {sources: rows, duplicates, verified: false, note: 'URLs and caller-supplied metadata only; no source was fetched or independently verified.'};
}
