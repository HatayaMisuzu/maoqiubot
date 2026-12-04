// C-only official API adapter. No SDK registration and no token persistence.
const official = 'https://api.github.com';
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
function repository(value) {
  if (typeof value !== 'string' || !repoPattern.test(value) || value.split('/').some(part => !part || part === '.' || part === '..')) return false;
  return true;
}
function id(value) { if (!Number.isSafeInteger(value) || value < 1) throw Error('INVALID_ID'); return value; }
export class GitHubAdapter {
  #repositories; #token; #origin; #closed = false; #calls = new Set();
  constructor({ repositories, tokenProvider, testOrigin }) {
    if (!Array.isArray(repositories) || !repositories.length || repositories.some(r => !repository(r))) throw Error('AUTHORIZATION_DENIED: explicit owner/repo allowlist required');
    if (typeof tokenProvider !== 'function') throw Error('CREDENTIAL_BRIDGE_MISSING: tokenProvider required; never store token in plugin config');
    this.#origin = official;
    if (testOrigin) {
      const u = new URL(testOrigin);
      if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.pathname !== '/' || u.username || u.password || u.search || u.hash) throw Error('INVALID_TEST_ORIGIN');
      this.#origin = u.origin;
    }
    this.#repositories = new Set(repositories.map(r => r.toLowerCase())); this.#token = tokenProvider;
  }
  async #request(repository, method, path, { body, signal, confirmed = false } = {}) {
    if (this.#closed) throw Error('ADAPTER_CLOSED');
    if (!this.#repositories.has(repository.toLowerCase())) throw Error('AUTHORIZATION_DENIED: repository not authorized');
    if (method !== 'GET' && confirmed !== true) throw Error('AUTHORIZATION_DENIED: write confirmation required');
    signal?.throwIfAborted();
    const control = new AbortController(); this.#calls.add(control);
    const combined = AbortSignal.any([control.signal, ...(signal ? [signal] : []), AbortSignal.timeout(15000)]);
    try {
      const token = await new Promise((resolve, reject) => {
        const aborted = () => reject(combined.reason ?? Error('ABORTED'));
        if (combined.aborted) return aborted();
        combined.addEventListener('abort', aborted, { once: true });
        Promise.resolve().then(() => this.#token({ signal: combined })).then(
          value => { combined.removeEventListener('abort', aborted); resolve(value); },
          error => { combined.removeEventListener('abort', aborted); reject(error); }
        );
      });
      combined.throwIfAborted();
      if (this.#closed) throw Error('ADAPTER_CLOSED');
      if (typeof token !== 'string' || !token || /[\r\n]/.test(token)) throw Error('CREDENTIAL_BRIDGE_MISSING: no usable credential');
      const encodedRepository = repository.split('/').map(encodeURIComponent).join('/');
      const response = await fetch(this.#origin + '/repos/' + encodedRepository + path, {
        method, redirect: 'error', signal: combined,
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      let bytes = 0; const chunks = [];
      for await (const chunk of response.body ?? []) { bytes += chunk.length; if (bytes > 262144) { control.abort(); throw Error('RESULT_LIMIT: GitHub response exceeds 256 KiB'); } chunks.push(chunk); }
      const text = Buffer.concat(chunks).toString('utf8').replaceAll(token, '[redacted]');
      if (!response.ok) throw Error('GITHUB_HTTP_' + response.status + ': ' + text.slice(0, 1000));
      const data = text ? JSON.parse(text) : null;
      return { status: response.status, requestId: response.headers.get('x-github-request-id'), data };
    } finally { this.#calls.delete(control); }
  }
  issues(repo, options) { return this.#request(repo, 'GET', '/issues?state=open&per_page=30', options); }
  createIssue(repo, { title, body = '', ...options }) { this.#text(title, 256); this.#text(body, 20000, true); return this.#request(repo, 'POST', '/issues', { ...options, body: { title, body } }); }
  updateIssue(repo, number, { title, body, state, ...options }) {
    const update = {};
    if (title !== undefined) { this.#text(title, 256); update.title = title; }
    if (body !== undefined) { this.#text(body, 20000, true); update.body = body; }
    if (state !== undefined) { if (!['open', 'closed'].includes(state)) throw Error('INVALID_STATE'); update.state = state; }
    if (!Object.keys(update).length) throw Error('EMPTY_UPDATE');
    return this.#request(repo, 'PATCH', '/issues/' + id(number), { ...options, body: update });
  }
  pulls(repo, options) { return this.#request(repo, 'GET', '/pulls?state=open&per_page=30', options); }
  createPull(repo, { title, body = '', head, base, draft = true, ...options }) {
    for (const value of [title, head, base]) this.#text(value, 256); this.#text(body, 20000, true);
    if (typeof draft !== 'boolean') throw Error('INVALID_DRAFT');
    return this.#request(repo, 'POST', '/pulls', { ...options, body: { title, body, head, base, draft } });
  }
  updatePull(repo, number, { title, body, state, ...options }) {
    const update = {};
    if (title !== undefined) { this.#text(title, 256); update.title = title; }
    if (body !== undefined) { this.#text(body, 20000, true); update.body = body; }
    if (state !== undefined) { if (!['open', 'closed'].includes(state)) throw Error('INVALID_STATE'); update.state = state; }
    if (!Object.keys(update).length) throw Error('EMPTY_UPDATE');
    return this.#request(repo, 'PATCH', '/pulls/' + id(number), { ...options, body: update });
  }
  runs(repo, options) { return this.#request(repo, 'GET', '/actions/runs?per_page=30', options); }
  jobs(repo, runId, options) { return this.#request(repo, 'GET', '/actions/runs/' + id(runId) + '/jobs?per_page=30', options); }
  releases(repo, options) { return this.#request(repo, 'GET', '/releases?per_page=30', options); }
  #text(value, max, empty = false) { if (typeof value !== 'string' || !empty && !value.trim() || value.length > max || value.includes('\0')) throw Error('INVALID_TEXT'); }
  close() { this.#closed = true; for (const call of this.#calls) call.abort(); this.#calls.clear(); this.#token = () => undefined; }
}
