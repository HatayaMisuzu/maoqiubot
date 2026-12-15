import { $, api, at, btn, confirmDialog, displayDialog, download, el, form, getSubbots, icon, items, notice, state, upload, url } from './lib.js';
import { renderMarkdown } from './markdown.js';
import { spaceEditor } from './space-editor.js';

const labels = {
  requirement: '项目要求', decision: '决定', handoff: '交接', comment: '留言', todo: '待办',
  start: '开始工作', result: '工作结果', progress: '进度', preference: '偏好',
  note: '笔记', experience: '专业经验', conclusion: '结论', verified: '已验证', next: '下一步'
};
const authorityBadges = {
  owner_confirmed: ['已确认', 'online'],
  system_evidence: ['系统证据', 'info'],
  external_source: ['外部来源', 'brand'],
  inferred: ['推断', 'question'],
  unverified: ['待核实', 'question']
};
const lifecycleBadges = {
  expired: ['已过期', 'error'],
  superseded: ['已取代', 'question'],
  archived: ['已归档', ''],
  upcoming: ['未生效', 'info'],
  historical: ['历史版本', ''],
  forgotten: ['已遗忘', 'error']
};
const badge = (text, tone = '') => el('span', 'badge' + (tone ? ' ' + tone : ''), text);
const options = keys => keys.map(id => ({ id, name: labels[id] || id }));
const empty = txt => el('p', 'empty', txt);

function display(title, ...contents) {
  const last = contents.at(-1);
  const opts = last && typeof last === 'object' && !(last instanceof Node) && !Array.isArray(last) ? contents.pop() : {};
  displayDialog(title, contents.filter(Boolean), [
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], opts);
}

function showSource(source) {
  const links = el('div', 'actions');
  if (source.url) {
    try {
      const target = new URL(source.url);
      if (['https:', 'http:'].includes(target.protocol)) {
        const a = el('a', '', '打开原始链接');
        a.href = target.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        links.append(a);
      }
    } catch {}
  }
  for (const id of source.attachmentIds || []) {
    links.append(
      btn('下载附件', () => download(id), 'secondary btn-xs', 'file'),
      btn('附件权限', async () => editSharing(await api('/attachments/' + url(id) + '?meta=1'), 'attachments', () => showSource(source), () => showSource(source)), 'ghost btn-xs')
    );
  }
  links.append(btn('调整分享范围', () => editSharing(source, 'sources', showSource, () => showSource(source)), 'ghost btn-xs'));
  display(source.title || '原件',
    el('small', '', [source.author, source.platform, at(source.createdAt)].filter(Boolean).join(' · ')),
    source.localRef ? el('p', 'muted', '外部引用 · ' + source.localRef.path + '（未验证原件是否仍可访问）') : null,
    source.attachmentIds?.length ? el('small', 'muted', '已保存附件副本，下载时可核对可读性。') : null,
    el('p', 'text', source.text || ''),
    links
  );
}

function editSharing(asset, area, onSave, back) {
  const ui = form(area === 'sources' ? '资料分享范围' : '附件分享范围 · ' + asset.name, [], '保存范围', async () => {
    const projectIds = Array.from(checks.querySelectorAll('input:checked'), input => input.value);
    const saved = await api('/' + area + '/' + url(asset.id), { projectIds, endpointIds: asset.endpointIds || [] }, 'PATCH');
    onSave(saved);
  }, { back });
  const checks = el('fieldset', 'handoff-files', el('legend', '', '可读取原件的项目'));
  for (const p of state.projects) {
    const input = el('input');
    input.type = 'checkbox';
    input.value = p.id;
    input.checked = asset.projectIds.includes(p.id);
    checks.append(el('label', '', input, p.name));
  }
  ui.body.prepend(checks);
}

const sourceById = async id => showSource(await api('/sources/' + url(id)));
const recordBadges = rec => {
  const out = [];
  const auth = rec.authorityState || rec.authority;
  if (auth && authorityBadges[auth]) out.push(badge(...authorityBadges[auth]));
  else if (rec.confirmation === 'user' || rec.confirmation === 'confirmed') out.push(badge('已确认', 'online'));
  else if (rec.confirmation === 'observed') out.push(badge('系统证据', 'info'));
  else if (rec.confirmation === 'inferred') out.push(badge('推断', 'question'));
  else if (rec.confirmation === 'unconfirmed') out.push(badge('待核实', 'question'));
  const st = rec.lifecycleState || rec.status;
  if (st && lifecycleBadges[st]) out.push(badge(...lifecycleBadges[st]));
  if (rec.hasConflict) out.push(badge('存在冲突', 'error'));
  if (rec.revision && rec.revision > 1) out.push(badge('v' + rec.revision));
  return out;
};
const recordRow = (rec, onContinue, onStartWork, extraActions = [], onOpenRef = null) => {
  const rowActions = [
    rec.sourceId ? btn('查看出处', () => sourceById(rec.sourceId), 'ghost btn-xs') : null,
    onContinue ? btn('接续此交接', onContinue, 'ghost btn-xs') : null,
    onStartWork ? btn('带入工作话题', onStartWork, 'secondary btn-xs', 'chat') : null,
    ...(onOpenRef && Array.isArray(rec.refs) ? rec.refs.slice(0, 3).map(refId => btn('关联 #' + String(refId).slice(0, 6), () => onOpenRef(refId), 'ghost btn-xs')) : []),
    ...extraActions
  ].filter(Boolean);
  const metaParts = [labels[rec.type] || rec.type, rec.author, at(rec.updatedAt || rec.createdAt)];
  if (rec.factKey) metaParts.push('键：' + rec.factKey);
  if (rec.validUntil) metaParts.push('有效至 ' + String(rec.validUntil).slice(0, 10));
  const badges = recordBadges(rec);
  return el('div', 'record',
    el('div', 'inline', el('small', 'muted', metaParts.filter(Boolean).join(' · ')), ...badges),
    rec.body ? renderMarkdown(rec.body) : null,
    rec.extra?.version ? el('small', 'muted', '版本 ' + rec.extra.version) : null,
    rec.evidence ? el('p', 'text', rec.evidence) : null,
    rowActions.length ? el('div', 'actions', ...rowActions) : null
  );
};

export const home = actions => {
  const editor = spaceEditor(actions, display);

  function createProject() {
    form('建立项目', [
      { key: 'name', label: '项目名称', required: true },
      { key: 'aliases', label: '别名（可选，用逗号分隔）' },
      { key: 'binding', label: '资料目录备注（可选）' },
      { key: 'templateSpaceId', label: '复用空间布局', options: [{ id: '', name: '默认布局' }, ...state.projects.map(p => ({ id: p.spaceId, name: p.name }))] }
    ], '创建', async d => {
      const aliases = String(d.aliases || '').split(/[,，]/).map(v => v.trim()).filter(Boolean);
      const p = await api('/projects', { name: d.name, aliases, binding: d.binding || undefined, templateSpaceId: d.templateSpaceId || undefined });
      await actions.load();
      await actions.openHome(p.id);
    });
  }

  async function bindWorkspace(projectId) {
    const current = items(await api('/projects/' + url(projectId) + '/workspaces'));
    const opts = state.instances.filter(i => i.id !== 'main').map(i => ({
      id: i.id,
      name: [i.name, i.profileId, i.workspaceRef, current.some(r => r.instanceId === i.id) ? '已绑定' : ''].filter(Boolean).join(' · ')
    }));
    if (!opts.length) {
      notice('暂无可新增的工作 Bot 工作区。');
      return;
    }
    const ui = form('绑定执行工作区', [
      { key: 'instanceId', label: '执行实例与工作区', options: opts, required: true },
      {
        key: 'access',
        label: '运行期间的项目资料权限',
        options: [
          { id: 'explicit', name: '仅提供明确选中的材料' },
          { id: 'read', name: '读取项目资料' },
          { id: 'append', name: '读取和追加资料或交接' },
          { id: 'manage', name: '读取、追加和编辑项目内容' }
        ]
      }
    ], '保存', async ({ instanceId, access }) => {
      const inst = state.instances.find(i => i.id === instanceId);
      await api('/projects/' + url(projectId) + '/workspaces', {
        instanceId,
        workspaceRef: inst.workspaceRef,
        allowAgentAccess: access !== 'explicit',
        agentPermission: access === 'explicit' ? 'read' : access
      });
      await actions.refresh();
    });
    const unbind = btn('解除绑定', async () => {
      const instanceId = ui.controls.instanceId.value;
      await api('/projects/' + url(projectId) + '/workspaces', { instanceId }, 'DELETE');
      ui.dialog.close();
      await actions.refresh();
    }, 'destructive-ghost');
    ui.save.before(unbind);
    const apiHint = el('small', 'muted', 'API 工作 Bot 不挂载本机工作区目录，仅能通过明确选中的材料读取。');
    apiHint.hidden = true;
    ui.controls.access.closest('label')?.after(apiHint);
    const showAccess = () => {
      const inst = state.instances.find(i => i.id === ui.controls.instanceId.value);
      const binding = current.find(row => row.instanceId === ui.controls.instanceId.value);
      const isApi = inst?.adapterKey === 'model-api';
      ui.controls.access.value = isApi ? 'explicit' : (binding?.allowAgentAccess ? binding.agentPermission : 'explicit');
      ui.controls.access.disabled = isApi;
      apiHint.hidden = !isApi;
      unbind.hidden = !binding;
    };
    ui.controls.instanceId.addEventListener('change', showAccess);
    showAccess();
  }

  function newRecord(projectId, path, previous) {
    const { controls } = form(previous ? '接续交接' : '写项目记录', [
      {
        key: 'type',
        label: '记录类型',
        options: path || previous
          ? options(['handoff'])
          : projectId
            ? options(['handoff', 'requirement', 'decision', 'experience', 'preference', 'note', 'todo', 'comment', 'verified', 'next'])
            : options(['note', 'preference', 'decision', 'experience', 'todo']),
        value: projectId ? 'handoff' : 'note'
      },
      { key: 'body', label: '内容', type: 'textarea', required: true },
      { key: 'factKey', label: '稳定标识键（可选，便于更新/去重）' },
      { key: 'validUntil', label: '有效期截止（可选，YYYY-MM-DD）', type: 'date' },
      { key: 'version', label: '成果版本（可选）', value: previous?.extra?.version },
      { key: 'remaining', label: '未完成事项（每行一项）', type: 'textarea', value: Array.isArray(previous?.extra?.remaining) ? previous.extra.remaining.join('\n') : '' }
    ], '保存', async ({ type, body, factKey, validUntil, version, remaining }) => {
      const extra = type === 'handoff'
        ? { ...(version ? { version } : {}), remaining: remaining.split('\n').map(item => item.trim()).filter(Boolean) }
        : {};
      await api(path || (projectId ? '/projects/' + url(projectId) + '/records' : '/records'), {
        type,
        body,
        extra,
        confirmation: 'user',
        ...(factKey?.trim() ? { factKey: factKey.trim() } : {}),
        ...(validUntil?.trim() ? { validUntil: validUntil.trim() + 'T23:59:59.000Z' } : {}),
        ...(previous ? { refs: [previous.id] } : {})
      });
      await actions.refresh();
    });
    const showHandoffFields = () => {
      for (const key of ['version', 'remaining']) controls[key].parentElement.hidden = controls.type.value !== 'handoff';
    };
    controls.type.addEventListener('change', showHandoffFields);
    showHandoffFields();
  }

  async function startHandoff(projectId, handoff) {
    const query = new URLSearchParams({ projectId });
    const searchQuery = new URLSearchParams({ projectId, kind: 'source', limit: '100', ...(handoff.sourceId ? { ref: handoff.sourceId } : {}) });
    const [workspaces, results] = await Promise.all([api('/projects/' + url(projectId) + '/workspaces'), api('/search?' + searchQuery)]);
    if (state.view !== 'home' || state.project !== projectId) return;
    const contacts = items(workspaces).map(w => {
      const online = state.instances.find(i => i.id === w.instanceId)?.online;
      return { id: w.instanceId, name: [w.name, w.profileId, w.workspaceRef, online ? '' : '离线'].filter(Boolean).join(' · ') };
    });
    if (!contacts.length) {
      notice('请先为这个项目绑定执行工作区。');
      return;
    }
    const sources = items(results).filter(result => result.kind === 'source');
    const excerpt = handoff.body.replace(/\s+/g, ' ').slice(0, 48);
    const attachments = el('fieldset', 'handoff-files');
    const attachmentStatus = el('small', 'muted');
    attachments.hidden = true;
    attachmentStatus.hidden = true;
    attachmentStatus.setAttribute('role', 'status');
    let submission;

    const ui = form('带入工作话题', [
      { key: 'instanceId', label: '接手的执行实例与工作区', options: contacts, required: true },
      { key: 'sourceId', label: '项目原件（可选）', options: [{ id: '', name: '请选择' }, ...sources.map(s => ({ id: s.id, name: (s.id === handoff.sourceId ? '交接出处 · ' : '') + s.summary.slice(0, 80) }))] }
    ], '创建工作话题', async ({ instanceId, sourceId }) => {
      const refs = [{ type: 'record', id: handoff.id, excerpt: '交接 · ' + excerpt }];
      if (sourceId) {
        const source = sources.find(s => s.id === sourceId);
        refs.push({ type: 'source', id: sourceId, excerpt: '原件 · ' + source.summary.slice(0, 48) });
        for (const checked of attachments.querySelectorAll('input:checked')) {
          refs.push({ type: 'attachment', id: checked.value, excerpt: '附件 · ' + checked.dataset.name });
        }
      }
      if (submission?.instanceId !== instanceId) submission = { instanceId, requestId: crypto.randomUUID() };
      const thread = await api('/threads', { instanceId, projectId, title: '接续 · ' + excerpt, requestId: submission.requestId });
      await actions.openWorkDraft(thread.id, refs);
    });

    const sourceInput = ui.controls.sourceId;
    ui.body.prepend(el('p', 'text', '交接 · ' + excerpt));
    sourceInput.parentElement.after(attachments, attachmentStatus);
    sourceInput.addEventListener('change', async () => {
      const sourceId = sourceInput.value;
      attachments.replaceChildren();
      attachments.hidden = true;
      attachmentStatus.hidden = !sourceId;
      attachmentStatus.textContent = sourceId ? '正在读取原件附件…' : '';
      if (!sourceId) return;
      try {
        const source = await api('/sources/' + url(sourceId) + '?' + query);
        const files = await Promise.all((source.attachmentIds || []).map(id => api('/attachments/' + url(id) + '?meta=1')));
        if (sourceInput.value !== sourceId) return;
        attachments.replaceChildren(el('legend', '', '选取附件'), ...files.map(file => {
          const input = el('input');
          input.type = 'checkbox';
          input.value = file.id;
          input.dataset.name = file.name;
          return el('label', '', input, file.name);
        }));
        attachments.hidden = !files.length;
        attachmentStatus.hidden = true;
      } catch (e) {
        if (sourceInput.value === sourceId) attachmentStatus.textContent = e.message;
      }
    });
  }

  function addSource(projectId) {
    form('保存资料', [
      { key: 'title', label: '标题', required: true },
      { key: 'text', label: '正文或署名摘要', type: 'textarea' },
      { key: 'author', label: '原作者' },
      { key: 'platform', label: '来源平台' },
      { key: 'url', label: '来源链接', type: 'url' },
      { key: 'file', label: '原件附件', type: 'file' }
    ], '归档', async d => {
      const attachmentIds = d.file ? [(await upload(d.file, projectId)).id] : [];
      await api('/submissions', {
        projectId: projectId || undefined,
        source: { title: d.title, text: d.text, author: d.author || undefined, platform: d.platform || undefined, url: d.url || undefined, attachmentIds }
      });
      await actions.refresh();
    });
  }

  function search(projectId, personal = false) {
    form('检索资料', [
      { key: 'q', label: '关键词' },
      {
        key: 'kind',
        label: '资料类型',
        options: [
          { id: 'all', name: '全部（记录/来源/集合/附件）' },
          { id: 'record', name: '记录与知识' },
          { id: 'source', name: '原始来源' },
          { id: 'entry', name: '空间集合条目' },
          { id: 'attachment', name: '附件元数据' }
        ],
        value: 'all'
      },
      {
        key: 'status',
        label: '状态范围',
        options: [
          { id: 'current', name: '仅当前有效' },
          { id: 'historical', name: '含历史版本' },
          { id: 'expired', name: '已过期' },
          { id: 'superseded', name: '已被取代' },
          { id: 'all', name: '全部状态' }
        ],
        value: 'current'
      },
      {
        key: 'sort',
        label: '排序方式',
        options: [
          { id: 'relevance', name: '按相关性与权威性' },
          { id: 'recent', name: '按最近更新' }
        ],
        value: 'relevance'
      },
      { key: 'platform', label: '来源平台（可选）' }
    ], '查找', async d => {
      const q = new URLSearchParams({ q: d.q, limit: '30', status: d.status || 'current', sort: d.sort || 'relevance' });
      if (projectId) q.set('projectId', projectId);
      if (personal) q.set('scope', 'personal');
      for (const key of ['kind', 'platform']) if (d[key]) q.set(key, d[key]);
      const results = el('div');
      const more = btn('加载更多', () => fetchPage(cursor), 'secondary');
      let cursor;
      const kindNames = { record: '记录', source: '原件', entry: '集合条目', attachment: '附件' };
      async function fetchPage(next) {
        if (next) q.set('cursor', next);
        const page = await api('/search?' + q);
        results.append(...(page.items.length ? page.items.map(r => {
          const itemBadges = [badge(kindNames[r.kind] || r.kind, 'brand')];
          if (r.type) itemBadges.push(badge(labels[r.type] || r.type));
          if (r.authority && authorityBadges[r.authority]) itemBadges.push(badge(...authorityBadges[r.authority]));
          if (r.status && lifecycleBadges[r.status]) itemBadges.push(badge(...lifecycleBadges[r.status]));
          if (r.revision && r.revision > 1) itemBadges.push(badge('v' + r.revision));
          const rowBtns = [];
          if (r.kind === 'record') rowBtns.push(btn('查看记录', () => openRecord(r.id), 'ghost btn-xs'));
          if (r.kind === 'source') rowBtns.push(btn('查看原件', () => sourceById(r.id), 'ghost btn-xs'));
          if (r.kind === 'attachment') rowBtns.push(btn('下载附件', () => download(r.id), 'ghost btn-xs'));
          if (r.kind === 'entry' && r.projectId) rowBtns.push(btn('打开所属空间', () => { $('dialog').close(); actions.openHome(r.projectId); }, 'ghost btn-xs'));
          if (r.kind === 'entry' && !r.projectId) rowBtns.push(btn('打开个人空间', () => { $('dialog').close(); actions.openHome('personal'); }, 'ghost btn-xs'));
          return el('div', 'record',
            el('div', 'inline', ...itemBadges, el('small', 'muted', at(r.at))),
            el('p', 'text', r.summary),
            rowBtns.length ? el('div', 'actions', ...rowBtns) : null
          );
        }) : [empty('没有匹配资料。')]));
        cursor = page.nextCursor;
        more.hidden = !cursor;
      }
      await fetchPage();
      displayDialog('检索结果', [results], [
        btn('返回检索', () => search(projectId, personal), 'ghost'),
        more,
        btn('关闭', () => $('dialog').close(), 'ghost')
      ]);
    });
  }

  async function openRecord(id) {
    const endpoint = '/records/' + url(id);
    const rec = await api(endpoint);
    const edit = () => form('编辑记录', [
      { key: 'body', label: '内容', type: 'textarea', value: rec.body, required: true },
      { key: 'factKey', label: '稳定标识键（可选）', value: rec.factKey || '' },
      { key: 'validUntil', label: '有效期截止（可选）', type: 'date', value: rec.validUntil ? String(rec.validUntil).slice(0, 10) : '' },
      {
        key: 'status',
        label: '生命周期状态',
        options: [
          { id: 'active', name: '现行有效' },
          { id: 'archived', name: '已归档' }
        ],
        value: rec.status === 'archived' ? 'archived' : 'active'
      },
      {
        key: 'confirmation',
        label: '确认性质',
        options: [
          { id: 'user', name: '由所有者确认' }, { id: 'unconfirmed', name: '待确认' },
          { id: 'inferred', name: '推测' }, { id: 'confirmed', name: '已确认' }, { id: 'observed', name: '观察记录' }
        ],
        value: rec.confirmation
      }
    ], '保存', async values => {
      await api(endpoint, {
        body: values.body,
        confirmation: values.confirmation,
        status: values.status,
        factKey: values.factKey?.trim() ? values.factKey.trim() : null,
        validUntil: values.validUntil?.trim() ? values.validUntil.trim() + 'T23:59:59.000Z' : null,
        expectedRevision: rec.revision
      }, 'PATCH');
      await actions.refresh();
      await openRecord(id);
    }, { back: () => openRecord(id) });

    const sharing = () => form('派生知识共享', [{
      key: 'mode',
      label: '项目中的可见性',
      options: [
        { id: 'source', name: '随资料访问权限共享' },
        { id: 'independent', name: '确认该版本可作为独立项目知识' },
        { id: 'hidden', name: '停止共享正文与修订' }
      ],
      value: rec.shareDerived === false ? 'hidden' : rec.independentKnowledge ? 'independent' : 'source'
    }], '保存', async ({ mode }) => {
      await api(endpoint, {
        expectedRevision: rec.revision,
        shareDerived: mode !== 'hidden',
        independentKnowledge: mode === 'independent',
        ...(mode === 'independent' ? { confirmation: 'user' } : {})
      }, 'PATCH');
      await actions.refresh();
      await openRecord(id);
    }, { back: () => openRecord(id) });

    const history = async () => {
      const { history: revisions } = await api(endpoint + '?history=1');
      display('修订历史', ...revisions.map(revision => el('article', 'record',
        el('div', 'inline', el('strong', '', '版本 v' + revision.revision + ' · ' + at(revision.createdAt)), ...recordBadges(revision)),
        revision.body ? renderMarkdown(revision.body) : el('p', 'text', '')
      )), { back: () => openRecord(id) });
    };

    const forget = async () => {
      const ok = await confirmDialog({
        title: '忘记记录',
        body: '该记录将退出检索和后续聊天召回。原件及已经送达的消息会保留。',
        confirmLabel: '确认忘记',
        destructive: true
      });
      if (!ok) return;
      await api(endpoint, { expectedRevision: rec.revision }, 'DELETE');
      $('dialog').close();
      await actions.refresh();
    };

    display(labels[rec.type] || '记录', recordRow(rec, null, null, [], openRecord), el('div', 'actions',
      btn('修订历史', history, 'ghost btn-xs'),
      rec.projectId ? btn('派生知识共享', sharing, 'secondary btn-xs') : null,
      rec.submitter === 'server' ? null : btn('编辑记录', edit, 'secondary btn-xs'),
      rec.submitter === 'server' ? null : btn('忘记记录', forget, 'destructive-ghost btn-xs')
    ));
  }

  function entryForm(c, path, entry) {
    const fields = c.fields.map(f => ({
      key: f.id,
      label: f.name + (f.type === 'record' ? '（记录 ID）' : ''),
      type: ({ number: 'number', date: 'date', attachment: 'file' }[f.type] || 'text'),
      value: f.type === 'attachment' ? undefined : entry?.values[f.id],
      options: f.type === 'select' && f.options ? [{ id: '', name: '请选择' }, ...f.options.map(id => ({ id, name: id }))] : undefined
    }));
    const clearAttachments = new Set();
    const ui = form((entry ? '编辑' : '添加') + c.name, fields, '保存', async raw => {
      const values = {};
      for (const field of c.fields) {
        const val = raw[field.id];
        if (!val) {
          if (entry && field.type === 'attachment' && clearAttachments.has(field.id)) {
            values[field.id] = null;
          } else if (entry && field.type !== 'attachment' && entry.values[field.id] != null) {
            values[field.id] = null;
          }
          continue;
        }
        values[field.id] = field.type === 'number'
          ? Number(val)
          : field.type === 'attachment'
            ? (await upload(val, state.project === 'personal' ? null : state.project)).id
            : val;
      }
      if (entry) for (const key of Object.keys(values)) {
        if (values[key] === entry.values[key]) delete values[key];
      }
      if (!Object.keys(values).length) throw new Error('请至少填写或更改一项内容。');
      if (entry) await api(path + '/' + url(entry.id), { values, expectedRevision: entry.revision, recordUserEdits: true }, 'PATCH');
      else await api(path, { values, recordUserEdits: true });
      await actions.refresh();
    });
    if (entry) {
      for (const field of c.fields) {
        if (field.type !== 'attachment' || !entry.values[field.id]) continue;
        const box = el('input');
        box.type = 'checkbox';
        box.addEventListener('change', () => {
          if (box.checked) clearAttachments.add(field.id);
          else clearAttachments.delete(field.id);
        });
        ui.controls[field.id]?.closest('label')?.after(
          el('label', 'check-field', box, el('span', '', '清空已有附件（' + field.name + '）'))
        );
      }
    }
  }

  function entriesTable(c, entries, view, route, emptyReason = '还没有条目。') {
    const favoriteField = c.fields.find(f => f.id === 'favorite');
    const claimedField = c.fields.find(f => f.id === 'claimed');
    const hiddenField = c.fields.find(f => f.id === 'hidden');
    const isYes = v => ['是', 'true', '1', '已收藏', '已隐藏', '忽略', 'hidden'].includes(String(v ?? '').toLowerCase());
    const toggleValues = field => {
      const opts = field?.options;
      if (opts && opts.length >= 2) {
        const yesOpt = opts.find(o => isYes(o)) ?? opts[1];
        const noOpt = opts.find(o => !isYes(o)) ?? opts[0];
        return [yesOpt, noOpt];
      }
      return ['是', '否'];
    };
    const toggleField = async (e, field, nextVal) => {
      await api(route + '/' + url(e.id), {
        values: { [field.id]: nextVal },
        expectedRevision: e.revision,
        recordUserEdits: true
      }, 'PATCH');
      await actions.refresh();
    };
    const deleteEntry = async e => {
      const ok = await confirmDialog({
        title: '删除集合条目',
        body: '确认删除该条记录吗？删除后不会自动恢复。',
        confirmLabel: '确认删除',
        destructive: true
      });
      if (!ok) return;
      await api(route + '/' + url(e.id), { expectedRevision: e.revision }, 'DELETE');
      await actions.refresh();
    };
    const originLabel = e => {
      const parts = [];
      if (e.expired) parts.push('已失效');
      if (e.userEditedFields?.length) parts.push('用户保留：' + e.userEditedFields.join('、'));
      if (e.updatedOrigin === 'schedule' || e.updatedOrigin === 'goal' || e.updatedOrigin === 'background') parts.push('后台维护更新');
      else if (e.updatedOrigin === 'user') parts.push('用户修改');
      else if (e.updatedOrigin) parts.push('来源：' + e.updatedOrigin);
      if (e.updatedAt) parts.push(at(e.updatedAt));
      return parts.join(' · ');
    };
    const cell = (f, e) => {
      const value = e.values[f.id];
      if (f.type === 'attachment' && value) {
        return el('div', 'actions', ...(Array.isArray(value) ? value : [value]).map(id => btn('下载附件', () => download(id), 'ghost btn-xs')));
      }
      if (f.type === 'record' && value) {
        return btn('打开记录', () => openRecord(value), 'ghost btn-xs');
      }
      if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) {
        try {
          const parsed = new URL(value.trim());
          if (['http:', 'https:'].includes(parsed.protocol)) {
            const a = el('a', '', parsed.hostname + (parsed.pathname.length > 1 ? parsed.pathname.slice(0, 28) : ''));
            a.href = parsed.href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            return a;
          }
        } catch {}
      }
      return value == null ? '—' : String(value);
    };
    if (!entries.length) return empty(emptyReason);
    const rowOps = e => {
      const ops = [btn('编辑', () => entryForm(c, route, e), 'ghost btn-xs')];
      if (claimedField) {
        const claimed = isYes(e.values.claimed);
        ops.push(btn(claimed ? '撤销领取标记' : '标记已领取', () => toggleField(e, claimedField, claimed ? '否' : '是'), 'ghost btn-xs'));
      }
      if (favoriteField) {
        const [yesV, noV] = toggleValues(favoriteField);
        const fav = isYes(e.values.favorite);
        ops.push(btn(fav ? '取消收藏' : '收藏', () => toggleField(e, favoriteField, fav ? noV : yesV), fav ? 'secondary btn-xs' : 'ghost btn-xs'));
      }
      if (hiddenField) {
        const [yesV, noV] = toggleValues(hiddenField);
        const hid = isYes(e.values.hidden);
        ops.push(btn(hid ? '恢复显示' : '忽略', () => toggleField(e, hiddenField, hid ? noV : yesV), 'ghost btn-xs'));
      }
      ops.push(btn('删除', () => deleteEntry(e), 'destructive-ghost btn-xs'));
      return el('div', 'actions', ...ops);
    };
    if (view === 'list') {
      return el('div', '', ...entries.map(e => el('article', 'record',
        originLabel(e) ? el('small', 'muted', originLabel(e)) : null,
        ...c.fields.map(f => el('p', '', el('small', '', f.name + '　'), cell(f, e))),
        rowOps(e)
      )));
    }
    return el('div', 'table-scroll', el('table', '',
      el('thead', '', el('tr', '', ...c.fields.map(f => el('th', '', f.name)), el('th', '', '维护与来源'), el('th', '', '操作'))),
      el('tbody', '', ...entries.map(e => el('tr', '',
        ...c.fields.map(f => el('td', '', cell(f, e))),
        el('td', '', el('small', 'muted', originLabel(e) || '—')),
        el('td', '', rowOps(e))
      )))
    ));
  }

  async function section(block, space, brief, timeline, dynamicMeta = null) {
    const config = block.config || {};
    const sectionEl = el('section', '', el('h3', '', block.title || ({
      brief: '当前要求', timeline: '最近进度', sources: '资料与来源', knowledge: '知识与经验',
      'work-status': '关联 Bot 与任务', collection: '资料', text: '正文', 'source-card': '资料出处', reference: '来源引用'
    }[block.type] || block.type)));
    const disabled = space.structure.disabledModules?.includes(block.type);
    if (disabled && block.type !== 'source-card') return el('section', '', el('small', 'muted', (block.title || block.type) + '已停用'));

    if (block.type === 'brief') {
      if (brief?.authoritativeSpecs?.specs?.length) {
        sectionEl.append(el('div', 'inline',
          badge('权威规范 ' + brief.authoritativeSpecs.specs.length + ' 条', 'online'),
          space.projectId ? btn('查看共享规范', () => actions.openProjectSpecs?.(space.projectId), 'ghost btn-xs') : null
        ));
      }
      if (brief?.conflicts?.length) {
        sectionEl.append(el('div', 'record',
          badge('发现 ' + brief.conflicts.length + ' 处事实冲突', 'error'),
          ...brief.conflicts.map(cf => el('small', 'muted', cf.summary))
        ));
      }
      const rs = [
        ...(brief?.requirements || []),
        ...(brief?.decisions || []),
        ...(brief?.openItems || []).map(body => ({ type: 'todo', body })),
        ...(brief?.pendingVerification || []).map(r => ({ type: '待核验', body: r.criteria.join('、') }))
      ];
      sectionEl.append(...rs.map(r => recordRow(r, null, null, r.id ? [btn('查看记录', () => openRecord(r.id), 'ghost btn-xs')] : [], openRecord)));
      if (brief?.verified?.length) sectionEl.append(el('h4', '', '已验证'), ...brief.verified.map(r => recordRow(r)));
      if (brief?.claimedVerification?.length) sectionEl.append(el('h4', '', '提交方自报 · 待核验'), ...brief.claimedVerification.map(r => recordRow(r)));
      if (brief?.nextSteps?.length) sectionEl.append(el('h4', '', '下一步'), ...brief.nextSteps.map(r => recordRow(r)));
      if (sectionEl.childElementCount === 1 && !block.actions?.length) return null;
    }

    if (block.type === 'timeline') {
      const latest = new Set();
      const visibleTimeline = timeline.filter(r => {
        if (r.lifecycleState && r.lifecycleState !== 'current') return false;
        if (r.type !== 'progress' || !r.taskId) return true;
        if (latest.has(r.taskId)) return false;
        latest.add(r.taskId);
        return true;
      }).slice(0, 40);
      if (!visibleTimeline.length && !block.actions?.length) return null;
      sectionEl.append(...(visibleTimeline.length ? visibleTimeline.map(r => r.type === 'handoff'
        ? recordRow(r, () => newRecord(space.projectId, null, r), () => startHandoff(space.projectId, r), [btn('查看记录', () => openRecord(r.id), 'ghost btn-xs')], openRecord)
        : recordRow(r, null, null, [btn('查看记录', () => openRecord(r.id), 'ghost btn-xs')], openRecord)
      ) : [empty('项目进度与交接会显示在这里。')]));
      if (timeline.length > 40) sectionEl.append(el('small', 'muted', `仅展示最近 40 条（共 ${timeline.length} 条），可用“检索资料”查看全部。`));
    }

    if (block.type === 'sources') {
      const q = new URLSearchParams({ limit: '25' });
      if (space.projectId) q.set('projectId', space.projectId);
      else q.set('scope', 'personal');
      const host = el('div');
      let offset = 0;
      let searchVal = '';
      const loadSources = async (reset = false) => {
        if (reset) { offset = 0; host.replaceChildren(); }
        q.set('offset', String(offset));
        if (searchVal) q.set('q', searchVal); else q.delete('q');
        const res = await api('/sources?' + q).catch(() => ({ items: [], total: 0, hasMore: false }));
        const list = items(res);
        if (reset && !list.length) {
          host.replaceChildren(empty('尚无已保存的原始资料。'));
          return;
        }
        for (const s of list) {
          host.append(el('div', 'record',
            el('div', 'inline',
              el('strong', '', s.title || '未命名原件'),
              s.platform ? badge(s.platform, 'brand') : null,
              s.attachmentIds?.length ? badge(s.attachmentIds.length + ' 附件', 'info') : null,
              el('small', 'muted', at(s.createdAt))
            ),
            s.text ? el('p', 'text', s.text.slice(0, 180)) : null,
            el('div', 'actions', btn('查看原件', () => showSource(s), 'ghost btn-xs'))
          ));
        }
        offset += list.length;
        moreBtn.hidden = !res.hasMore;
      };
      const searchInput = el('input', 'collection-search');
      searchInput.type = 'search';
      searchInput.placeholder = '按标题或正文筛选来源…';
      let timer;
      searchInput.oninput = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { searchVal = searchInput.value.trim(); loadSources(true); }, 150);
      };
      const moreBtn = btn('加载更多来源', () => loadSources(false), 'ghost btn-xs');
      moreBtn.hidden = true;
      sectionEl.append(
        el('div', 'actions', btn('保存资料', () => addSource(space.projectId), 'secondary btn-xs', 'file'), searchInput),
        host,
        moreBtn
      );
      await loadSources(true);
    }

    if (block.type === 'knowledge') {
      const host = el('div');
      let statusTab = 'current';
      const loadKnowledge = async () => {
        if (statusTab === 'experiences') {
          const expUrl = space.projectId ? '/projects/' + url(space.projectId) + '/experiences?limit=30' : '/workbench/experiences?limit=30';
          const expRes = await api(expUrl).catch(() => ({ items: [] }));
          const exps = items(expRes);
          host.replaceChildren(...(exps.length ? exps.map(exp => el('div', 'record',
            el('div', 'inline',
              el('strong', '', exp.title),
              badge(exp.stage === 'adopted' ? '已验证' : exp.stage, exp.stage === 'adopted' ? 'online' : 'info'),
              exp.verifiedCount > 0 ? badge('已验证 ' + exp.verifiedCount + ' 次', 'online') : null,
              el('small', 'muted', at(exp.updatedAt))
            ),
            el('p', 'text', exp.summary),
            exp.condition ? el('small', 'muted', '适用条件：' + exp.condition) : null,
            space.projectId && !exp.botId ? null : el('div', 'actions',
              btn('发布为项目共享经验', async () => {
                await api('/workbench/experiences/' + url(exp.id) + '/publish', { targetProjectId: space.projectId });
                notice('已发布到项目共享知识库。');
                await loadKnowledge();
              }, 'ghost btn-xs')
            )
          )) : [empty('尚无已沉淀的专业经验。')]));
          return;
        }
        const rq = new URLSearchParams({ status: statusTab, limit: '30' });
        if (space.projectId) rq.set('projectId', space.projectId);
        else rq.set('scope', 'personal');
        const res = await api('/records?' + rq).catch(() => ({ items: [], conflicts: [] }));
        const recs = items(res);
        const nodes = [];
        if (res.conflicts?.length && statusTab === 'current') {
          nodes.push(el('div', 'record', badge('存在 ' + res.conflicts.length + ' 处事实冲突', 'error'), ...res.conflicts.map(c => el('small', 'muted', c.summary))));
        }
        nodes.push(...(recs.length ? recs.map(r => recordRow(r, null, null, [btn('查看/编辑', () => openRecord(r.id), 'ghost btn-xs')], openRecord)) : [empty('该状态下暂无记录。')]));
        host.replaceChildren(...nodes);
      };
      const kTabs = [['current', '当前有效'], ['expired', '已过期'], ['superseded', '已取代'], ['experiences', '专业经验'], ['all', '全部']];
      const tabBtns = kTabs.map(([id, label]) => btn(label, () => {
        statusTab = id;
        tabBtns.forEach((tb, idx) => { tb.className = kTabs[idx][0] === id ? 'secondary btn-xs' : 'ghost btn-xs'; });
        loadKnowledge();
      }, id === 'current' ? 'secondary btn-xs' : 'ghost btn-xs'));
      sectionEl.append(el('div', 'actions', btn('写记录', () => newRecord(space.projectId), 'secondary btn-xs', 'edit'), ...tabBtns), host);
      await loadKnowledge();
    }

    if (block.type === 'work-status') {
      if (!space.projectId) {
        sectionEl.append(empty('关联 Bot 与任务视图用于项目空间。'));
      } else {
        const [goalsRes, schedsRes, delivsRes] = await Promise.all([
          api('/goals?projectId=' + url(space.projectId)).catch(() => ({ items: [] })),
          api('/automations/schedules?projectId=' + url(space.projectId)).catch(() => ({ items: [] })),
          api('/deliverables?projectId=' + url(space.projectId)).catch(() => ({ items: [] }))
        ]);
        const projectBots = getSubbots().filter(s => s.subbot?.lifecycleState === 'active' && (s.subbot?.projectIds || []).includes(space.projectId));
        const activeGoals = items(goalsRes);
        const scheds = items(schedsRes).filter(s => s.state !== 'cancelled');
        const delivs = items(delivsRes);
        const summaryCards = [];
        if (projectBots.length) {
          summaryCards.push(el('div', 'record',
            el('strong', '', `项目小毛球 (${projectBots.length})`),
            el('div', 'actions', ...projectBots.map(b => btn(b.name + ' · 对话', () => actions.openDraft(b.id, space.projectId), 'secondary btn-xs')))
          ));
        }
        if (activeGoals.length) {
          summaryCards.push(el('div', 'record',
            el('strong', '', `持续目标 (${activeGoals.length})`),
            ...activeGoals.slice(0, 6).map(g => el('div', 'inline', badge(g.status, g.status === 'running' ? 'working' : 'info'), el('span', '', g.title)))
          ));
        }
        if (scheds.length) {
          summaryCards.push(el('div', 'record',
            el('strong', '', `自动维护计划 (${scheds.length})`),
            ...scheds.slice(0, 6).map(s => el('div', 'inline',
              badge(s.state, s.state === 'active' ? 'online' : 'question'),
              el('span', '', s.name),
              btn('立即运行', async () => { await api('/automations/schedules/' + url(s.id) + '/run', {}); notice('已触发运行。'); await actions.refresh(); }, 'ghost btn-xs')
            ))
          ));
        }
        if (delivs.length) {
          summaryCards.push(el('div', 'record',
            el('strong', '', `项目交付物 (${delivs.length})`),
            btn('查看全部交付物', () => actions.openProjectDeliverables?.(space.projectId), 'ghost btn-xs')
          ));
        }
        sectionEl.append(...(summaryCards.length ? summaryCards : [empty('当前项目暂无关联的活跃 Bot、持续目标或维护计划。')]));
      }
    }

    if (block.type === 'text') sectionEl.append(config.text ? renderMarkdown(config.text) : empty('暂无正文。'));
    if (config.sourceId) {
      if (block.type === 'source-card' && !disabled) {
        const s = await api('/sources/' + url(config.sourceId));
        sectionEl.append(el('strong', '', s.title), el('p', 'text', s.text?.slice(0, 200) || ''));
      }
      sectionEl.append(btn('查看出处', () => sourceById(config.sourceId), 'ghost btn-xs', 'file'));
    }

    if (block.type === 'collection') {
      const c = space.structure.collections.find(c => c.id === config.collectionId);
      if (!c) return sectionEl;
      const route = '/collections/' + url(c.id) + '/entries';
      const data = await api(route + '?blockId=' + url(block.id));
      const rawItems = items(data);
      if (!rawItems.length && !block.actions?.length && (config.filter || (c.name === '资料' && block.title === '资料'))) return null;
      const emptyReason = dynamicMeta?.emptyReason || '还没有条目。';
      const toolbar = el('div', 'actions', btn('添加条目', () => entryForm(c, route), 'secondary btn-xs', 'plus'));
      sectionEl.append(toolbar);
      if (!config.filter && !data.groups?.length) {
        const host = el('div');
        const pager = el('div', 'actions');
        const categoryField = c.fields.find(f => f.id === 'category');
        const statusField = c.fields.find(f => f.id === 'status');
        const hasIssueDate = c.fields.some(f => f.id === 'issueDate');
        const hasHidden = c.fields.some(f => f.id === 'hidden');
        const hasFavorite = c.fields.some(f => f.id === 'favorite');
        const filterState = { tab: 'active', category: '', status: '', q: '', sortBy: '', sortDir: 'desc', page: 0 };
        const pageSize = 30;
        const isYes = v => ['是', 'true', '1', '已收藏', '已隐藏', '忽略', 'hidden'].includes(String(v ?? '').toLowerCase());
        const latestDate = hasIssueDate
          ? rawItems.map(e => String(e.values.issueDate || '')).filter(Boolean).sort().at(-1) || ''
          : '';
        const renderFiltered = () => {
          let list = rawItems.filter(e => {
            if (e.expired && ['active', 'today'].includes(filterState.tab)) return false;
            if (filterState.tab === 'expired' && !e.expired) return false;
            if (hasHidden && filterState.tab === 'active' && isYes(e.values.hidden)) return false;
            if (filterState.tab === 'today' && ((hasHidden && isYes(e.values.hidden)) || (latestDate && e.values.issueDate !== latestDate))) return false;
            if (filterState.tab === 'favorite' && !isYes(e.values.favorite)) return false;
            if (filterState.tab === 'hidden' && !isYes(e.values.hidden)) return false;
            if (filterState.category && String(e.values.category ?? '') !== filterState.category) return false;
            if (filterState.status && String(e.values.status ?? '') !== filterState.status) return false;
            if (filterState.q && !Object.values(e.values).some(v => v != null && String(v).toLowerCase().includes(filterState.q))) return false;
            return true;
          });
          if (filterState.sortBy) {
            const k = filterState.sortBy;
            const sign = filterState.sortDir === 'desc' ? -1 : 1;
            list = [...list].sort((a, b) => {
              const l = k === 'updatedAt' ? a.updatedAt : (a.values[k] ?? '');
              const r = k === 'updatedAt' ? b.updatedAt : (b.values[k] ?? '');
              return sign * (typeof l === 'number' && typeof r === 'number' ? l - r : String(l).localeCompare(String(r), 'zh-Hans'));
            });
          }
          const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
          if (filterState.page >= totalPages) filterState.page = totalPages - 1;
          const start = filterState.page * pageSize;
          const pageItems = list.slice(start, start + pageSize);
          host.replaceChildren(entriesTable(c, pageItems, config.view, route, rawItems.length ? '当前筛选条件下没有匹配条目。' : emptyReason));
          pager.replaceChildren();
          if (list.length > pageSize) {
            const prev = btn('上一页', () => { filterState.page = Math.max(0, filterState.page - 1); renderFiltered(); }, 'ghost btn-xs');
            const next = btn('下一页', () => { filterState.page = Math.min(totalPages - 1, filterState.page + 1); renderFiltered(); }, 'ghost btn-xs');
            prev.disabled = filterState.page === 0;
            next.disabled = filterState.page >= totalPages - 1;
            pager.append(prev, el('small', 'muted', `第 ${filterState.page + 1} / ${totalPages} 页 · 共 ${list.length} 条`), next);
          }
        };
        const tabs = [
          ['active', '当前有效'],
          ...(rawItems.some(e => e.expired) ? [['expired', '已失效']] : []),
          ...(hasIssueDate ? [['today', latestDate ? '本期 (' + latestDate + ')' : '今日']] : []),
          ...(hasFavorite ? [['favorite', '收藏']] : []),
          ...(hasHidden ? [['hidden', '已忽略']] : [])
        ];
        if (tabs.length > 1) {
          const tabButtons = tabs.map(([id, label]) => btn(label, () => {
            filterState.tab = id;
            filterState.page = 0;
            tabButtons.forEach((tb, idx) => { tb.className = tabs[idx][0] === id ? 'secondary btn-xs' : 'ghost btn-xs'; });
            renderFiltered();
          }, id === 'active' ? 'secondary btn-xs' : 'ghost btn-xs'));
          toolbar.append(...tabButtons);
        }
        if (categoryField?.options?.length) {
          const sel = el('select');
          sel.append(Object.assign(el('option', '', '全部类别'), { value: '' }), ...categoryField.options.map(o => Object.assign(el('option', '', o), { value: o })));
          sel.onchange = () => { filterState.category = sel.value; filterState.page = 0; renderFiltered(); };
          toolbar.append(sel);
        }
        if (statusField?.options?.length) {
          const sel = el('select');
          sel.append(Object.assign(el('option', '', '全部状态'), { value: '' }), ...statusField.options.map(o => Object.assign(el('option', '', o), { value: o })));
          sel.onchange = () => { filterState.status = sel.value; filterState.page = 0; renderFiltered(); };
          toolbar.append(sel);
        }
        const sortSel = el('select');
        sortSel.append(
          Object.assign(el('option', '', '默认排序'), { value: '' }),
          Object.assign(el('option', '', '最近更新 ↓'), { value: 'updatedAt:desc' }),
          ...c.fields.slice(0, 8).map(f => Object.assign(el('option', '', f.name + ' ↑'), { value: f.id + ':asc' }))
        );
        sortSel.onchange = () => {
          const [f, d] = sortSel.value ? sortSel.value.split(':') : ['', 'desc'];
          filterState.sortBy = f;
          filterState.sortDir = d || 'asc';
          filterState.page = 0;
          renderFiltered();
        };
        toolbar.append(sortSel);
        const searchBox = el('input', 'collection-search');
        searchBox.type = 'search';
        searchBox.placeholder = '按关键词筛选…';
        searchBox.setAttribute('aria-label', '按关键词筛选条目');
        let debounceTimer;
        searchBox.oninput = () => {
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            filterState.q = searchBox.value.trim().toLowerCase();
            filterState.page = 0;
            renderFiltered();
          }, 120);
        };
        toolbar.append(searchBox);
        renderFiltered();
        sectionEl.append(host, pager);
      } else if (data.groups?.length) {
        for (const g of data.groups) sectionEl.append(el('h4', '', g.value || '未分组'), entriesTable(c, g.items, config.view, route, emptyReason));
      } else {
        sectionEl.append(entriesTable(c, rawItems.slice(0, 100), config.view, route, emptyReason));
      }
    }

    if (!disabled) {
      for (const a of block.actions || []) {
        const route = '/spaces/' + url(space.id) + '/actions/' + url(a.id);
        const params = a.params || {};
        sectionEl.append(btn(a.label, async () => {
          if (a.type === 'openSource') showSource(await api(route, {}));
          if (a.type === 'writeHandoff') newRecord(space.projectId, route);
          if (a.type === 'addEntry') {
            const c = space.structure.collections.find(x => x.id === (params.collectionId || config.collectionId));
            if (c) entryForm(c, route);
          }
        }, 'ghost btn-xs'));
      }
    }
    return sectionEl;
  }

  async function draw(serial) {
    const pid = state.project;
    const personal = pid === 'personal';
    const project = personal ? { spaceId: 'personal', name: '个人空间' } : state.projects.find(p => p.id === pid);
    $('compose').replaceChildren();
    $('compose').dataset.key = '';
    const statusBanner = $('status-banner');
    if (statusBanner) { statusBanner.hidden = true; statusBanner.replaceChildren(); }
    const crumb = $('crumb');

    if (!pid) {
      if (crumb) { crumb.hidden = false; crumb.className = 'crumb'; crumb.textContent = '毛球之家'; }
      $('heading').textContent = '项目与空间目录';
      $('subhead').textContent = '';
      $('tools').replaceChildren(
        btn('检索资料', () => search(null), 'secondary', 'search'),
        btn('建立项目', createProject, 'primary', 'plus')
      );
      const projectRow = p => {
        const row = btn('', () => actions.openHome(p.id), 'project-link');
        const name = el('strong', '', p.name);
        if (p.state === 'paused') name.append(' · 已暂停');
        if (duplicateNames.has(p.name)) name.append(el('small', 'muted', ' · ' + p.id.slice(0, 8)));
        row.append(el('span', 'folder-tile', icon('folder')), name, icon('chevron'));
        return row;
      };
      const names = new Set(), duplicateNames = new Set();
      for (const p of state.projects) {
        if (names.has(p.name)) duplicateNames.add(p.name);
        names.add(p.name);
      }
      const searchProjects = el('input', 'collection-search');
      searchProjects.type = 'search';
      // A late project change notification can refresh the directory during a search.
      const previousSearch = $('content').querySelector('.directory input[type="search"]');
      if (previousSearch instanceof HTMLInputElement) searchProjects.value = previousSearch.value;
      searchProjects.placeholder = '查找名称、别名或项目 ID';
      searchProjects.setAttribute('aria-label', '查找项目');
      const directory = el('div');
      const renderProjects = () => {
        const query = searchProjects.value.trim().toLowerCase();
        const matches = state.projects.filter(p => [p.id, p.name, ...(p.aliases || [])].some(v => String(v).toLowerCase().includes(query)));
        const visible = matches.filter(p => p.state !== 'archived');
        const archived = matches.filter(p => p.state === 'archived');
        const group = (title, list) => {
          const body = el('div', 'project-list');
          const fold = el('details', '', el('summary', '', title + '（' + list.length + '）'), body);
          fold.ontoggle = () => { if (fold.open && !body.childElementCount) body.append(...list.map(projectRow)); };
          fold.open = Boolean(query);
          return fold;
        };
        directory.replaceChildren(el('div', 'project-list', ...visible.slice(0, 12).map(projectRow)));
        if (visible.length > 12) directory.append(group('更多项目', visible.slice(12)));
        if (archived.length) directory.append(group('已封存项目', archived));
        if (!matches.length) directory.append(empty(query ? '没有匹配的项目。' : '建立第一个项目后，可以在这里保存资料和交接。'));
      };
      searchProjects.oninput = renderProjects;
      renderProjects();
      $('content').replaceChildren(el('div', 'page directory',
        el('div', 'personal-shelf',
          el('div', '', el('h2', '', '个人空间'), el('p', 'muted', '收藏原件，整理跨项目个人资料与记忆。')),
          el('div', 'actions',
            btn('打开个人空间', () => actions.openHome('personal'), 'primary', 'arrow'),
            btn('保存个人资料', () => addSource(null), 'secondary', 'file')
          )
        ),
        el('h2', '', '项目目录'),
        searchProjects, directory
      ));
      return;
    }

    if (!project) throw new Error('找不到此项目。');
    const [space, brief, timeline, workspaces, specsRes, teamsRes, delivsRes, schedsRes] = await Promise.all([
      api('/spaces/' + url(project.spaceId)),
      personal ? null : api('/projects/' + url(pid) + '/brief'),
      personal ? [] : api('/projects/' + url(pid) + '/timeline'),
      personal ? null : api('/projects/' + url(pid) + '/workspaces'),
      personal ? null : api('/projects/' + url(pid) + '/specs').catch(() => ({ items: [] })),
      personal ? null : api('/teams?projectId=' + url(pid)).catch(() => ({ items: [] })),
      personal ? null : api('/deliverables?projectId=' + url(pid)).catch(() => ({ items: [] })),
      personal ? null : api('/automations/schedules?projectId=' + url(pid)).catch(() => ({ items: [] }))
    ]);
    const dynamicSchedules = items(schedsRes).filter(s => s.state !== 'cancelled' && s.authScope?.spaceDelivery);
    const primarySchedule = dynamicSchedules[0] || null;
    const latestOcc = primarySchedule
      ? items(await api('/automations/schedules/' + url(primarySchedule.id) + '/occurrences?limit=1').catch(() => ({ items: [] })))[0] || null
      : null;
    const dynamicMeta = primarySchedule ? {
      schedule: primarySchedule,
      latestOcc,
      emptyReason: primarySchedule.lastError
        ? '最近一次更新失败：' + primarySchedule.lastError
        : !primarySchedule.lastRunAt
          ? '该动态空间已绑定自动更新计划（' + primarySchedule.name + '），尚未执行首次更新，可点击上方“立即刷新”运行。'
          : latestOcc?.deliveryJson?.status === 'delivered_empty'
            ? '最近一次来源核验正常（' + at(primarySchedule.lastRunAt) + '），本期无新增条目。'
            : '当前暂无条目，最近运行：' + at(primarySchedule.lastRunAt)
    } : null;
    const page = space.structure.pages.find(p => p.id === state.page) || space.structure.pages[0];
    const paused = !personal && ['archived', 'paused'].includes(brief?.project?.state);
    const archived = paused && brief.project.state === 'archived';
    const pending = paused && brief.project.pending?.length;
    const reviewOnly = pending && brief.project.pending.every(p => p.kind === 'occurrence' && p.status === 'uncertain');
    const changeState = async action => {
      const label = { archive: '封存项目', pause: '暂停项目', resume: '重新启动项目' }[action];
      const ok = await confirmDialog({
        title: label + ' · ' + project.name,
        body: action === 'resume'
          ? (reviewOnly ? '请先核对列出的不确定轮次。相关计划会继续暂停，仅恢复其余安排。' : '核对后恢复先前有效的计划和目标。已过期的触发不会补跑，已取消任务不会重发。')
          : '暂停本项目的目标和计划，撤回排队任务，申请停止在途运行。资料和工作记录会保留，查阅不会恢复执行。',
        confirmLabel: label
      });
      if (!ok) return;
      const result = await api('/projects/' + url(pid) + '/lifecycle', { action, pausedAt: brief.project.pausedAt,
        reviewedOccurrences: reviewOnly ? brief.project.pending.map(p => p.id) : undefined });
      await actions.refresh();
      notice(result.blocked?.length ? '部分计划未恢复 · ' + result.blocked.map(b => b.reason).join('、')
        : result.verifiedClear === false ? '停止待核对，请查看项目中的运行状态。' : label + '成功');
    };
    const blocks = await Promise.all(page.blocks.map(b => section(b, space, brief, items(timeline), dynamicMeta)));
    if (!actions.current(serial)) return;

    const specCount = items(specsRes).length;
    const teamCount = items(teamsRes).length;
    const delivCount = items(delivsRes).length;

    if (crumb) { crumb.hidden = false; crumb.className = 'crumb'; crumb.textContent = '毛球之家'; }
    $('heading').textContent = project.name;
    const workspaceList = items(workspaces);
    const inspect = async () => {
      const rows = await Promise.all(workspaceList.map(async w => {
        const checked = await api('/projects/' + url(pid) + '/workspaces/' + url(w.instanceId));
        const status = { unbound: '未绑定本机目录', remote: '远程节点，需在原连接器核对', missing: '目录已失联',
          unverified: '暂时无法安全核对', directory: '当前目录未发现 Git 仓库', git: checked.dirty ? '有未提交变更' : '工作区干净' };
        return el('div', 'record',
          el('strong', '', w.name + ' · ' + status[checked.state]),
          el('p', 'text', [checked.workspaceRef, checked.branch, checked.version].filter(Boolean).join(' · ')),
          checked.files?.length ? el('small', 'muted', '根目录文件（节选） · ' + checked.files.join('、')) : null);
      }));
      display('工作区实时核对', el('p', 'muted', '仅查看已绑定目录。此处没有复制仓库或创建备份。'), ...rows);
    };
    $('subhead').textContent = personal ? '个人资料空间' : paused
      ? (archived ? '已封存' : '已暂停') + (pending ? ' · 停止待核对' : ' · 查阅不会恢复执行')
      : workspaceList.map(i => [i.name, i.workspaceRef].filter(Boolean).join(' · ')).join(' / ');
    $('tools').replaceChildren(
      btn('检索资料', () => search(personal ? null : pid, personal), 'secondary', 'search'),
      ...(!personal ? [
        btn(`共享规范${specCount ? ' (' + specCount + ')' : ''}`, () => actions.openProjectSpecs?.(pid), 'secondary', 'shield'),
        btn(`协作小组${teamCount ? ' (' + teamCount + ')' : ''}`, () => actions.openProjectTeams?.(pid), 'secondary', 'bot'),
        btn(`交付物${delivCount ? ' (' + delivCount + ')' : ''}`, () => actions.openProjectDeliverables?.(pid), 'secondary', 'file'),
        ...(workspaceList.length ? [btn('核对工作区', inspect, 'secondary')] : []),
        btn('绑定工作区', () => bindWorkspace(pid), 'secondary')
      ] : [])
    );

    const pages = el('nav', 'pages', ...space.structure.pages.map(p => btn(p.title, () => actions.openHome(pid, p.id), page.id === p.id ? 'active' : 'ghost')));
    pages.setAttribute('aria-label', '空间页面');
    pages.querySelector('.active')?.setAttribute('aria-current', 'page');

    const grid = el('div', 'blocks', ...blocks);
    grid.style.setProperty('--columns', page.columns || 1);

    const exportArchive = async () => {
      const q = personal ? 'scope=personal' : 'projectId=' + url(pid);
      const data = await api('/home/export?' + q);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      const link = el('a');
      link.href = href;
      link.download = `maoqiu-home-${personal ? 'personal' : pid.slice(0, 8)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 3000);
      notice('已导出空间分享索引（JSON，不含附件本体与凭据；完整灾难恢复请使用独立备份）。');
    };

    const manage = () => display('空间设置', el('div', 'settings-list',
      btn('编辑空间信息', () => editor.spaceMeta(space, manage), 'settings-row', 'sliders'),
      btn('编辑页面', () => editor.page(space, page, manage), 'settings-row', 'edit'),
      btn('新建页面', () => editor.page(space, null, manage), 'settings-row', 'plus'),
      btn('管理集合', () => editor.collections(space, manage), 'settings-row', 'folder'),
      btn('管理模块', () => editor.modules(space, manage), 'settings-row', 'layers'),
      btn('导出空间分享索引（JSON，不含附件本体）', exportArchive, 'settings-row', 'file'),
      space.revision > 1 ? btn('恢复布局', () => editor.restore(space, manage), 'settings-row', 'task') : null
    ));

    let projectChatBar = null;
    if (!personal && !paused) {
      const chatButtons = [
        btn('和毛球聊此项目', () => actions.openDraft('main', pid), 'secondary btn-sm', 'yarn')
      ];
      for (const sub of getSubbots()) {
        const meta = sub.subbot || {};
        if (meta.lifecycleState === 'active' && (meta.projectIds || []).includes(pid)) {
          chatButtons.push(btn(`小毛球 ${sub.name} · 新话题`, () => actions.openDraft(sub.id, pid), 'secondary btn-sm', 'sparkles'));
        }
      }
      for (const w of workspaceList) {
        const inst = state.instances.find(i => i.id === w.instanceId);
        const allowed = inst && inst.settings?.enabled !== false && inst.settings?.allowDirect !== false &&
          (!inst.settings?.allowedProjects || inst.settings.allowedProjects.includes(pid));
        if (allowed) {
          chatButtons.push(btn(inst.name + ' · 新建项目话题', () => actions.openDraft(inst.id, pid), 'secondary btn-sm', 'bot'));
        }
      }
      if (!workspaceList.length && !getSubbots().some(s => (s.subbot?.projectIds || []).includes(pid))) {
        chatButtons.push(btn('绑定工作区以开启工作 Bot 对话', () => bindWorkspace(pid), 'ghost btn-sm', 'sliders'));
      }
      projectChatBar = el('div', 'project-chat-bar',
        el('span', 'project-chat-bar-title', '项目对话与多 Bot 协作'),
        el('div', 'actions', ...chatButtons)
      );
    }

    let dynamicBar = null;
    if (primarySchedule && !paused) {
      const delivery = latestOcc?.deliveryJson || null;
      const statusText = [
        '动态更新：' + primarySchedule.name,
        primarySchedule.state === 'active' ? '运行中' : primarySchedule.state,
        primarySchedule.lastRunAt ? '最近更新 ' + at(primarySchedule.lastRunAt) : '尚未运行',
        delivery?.summary ? delivery.summary : (primarySchedule.lastError ? '错误：' + primarySchedule.lastError : '')
      ].filter(Boolean).join(' · ');
      const showHistory = async () => {
        const occs = items(await api('/automations/schedules/' + url(primarySchedule.id) + '/occurrences?limit=15'));
        display('动态空间运行与来源核验记录', ...(occs.length ? occs.map(o => el('div', 'record',
          el('strong', '', [o.status, at(o.startedAt || o.plannedAt)].filter(Boolean).join(' · ')),
          o.deliveryJson?.summary ? el('p', 'text', o.deliveryJson.summary) : null,
          o.resultSummary ? el('p', 'text', o.resultSummary) : null,
          o.error ? el('small', 'muted', '原因：' + o.error) : null
        )) : [empty('尚无运行记录。')]));
      };
      dynamicBar = el('div', 'project-chat-bar',
        el('span', 'project-chat-bar-title', statusText),
        el('div', 'actions',
          btn('立即刷新', async () => {
            await api('/automations/schedules/' + url(primarySchedule.id) + '/run', {});
            notice('已触发本期刷新，完成后页面会自动更新。');
            await actions.refresh();
          }, 'primary btn-xs'),
          btn('运行与来源记录', showHistory, 'ghost btn-xs')
        )
      );
    }

    const useTheme = space.structure.theme;
    const holder = el('div', 'page',
      pages,
      dynamicBar,
      projectChatBar,
      el('div', 'space-actions actions',
        !personal && !paused ? btn('暂停项目', () => changeState('pause'), 'ghost btn-sm') : null,
        !personal && !archived ? btn('封存项目', () => changeState('archive'), 'ghost btn-sm') : null,
        paused && (!pending || reviewOnly) ? btn('重新启动项目', () => changeState('resume'), 'secondary btn-sm') : null,
        pending ? btn('重新核对停止状态', () => actions.refresh(), 'secondary btn-sm') : null,
        ...space.structure.collections.filter(c => c.name === '资料').map(c => btn('添加资料条目', () => entryForm(c, '/collections/' + url(c.id) + '/entries'), 'ghost btn-sm')),
        btn('写记录', () => newRecord(personal ? null : pid), 'primary btn-sm', 'edit'),
        btn('保存资料', () => addSource(personal ? null : pid), 'secondary btn-sm', 'file'),
        btn('空间设置', manage, 'ghost btn-sm', 'sliders')
      ),
      pending ? el('div','actions',...brief.project.pending.map(p => {
        const label = (p.threadId ? '查看运行' : '核对轮次') + ' #' + p.id.slice(0,8) + ' · ' + p.status;
        return btn(label, async () => {
          if (p.threadId) return actions.openThread(p.threadId);
          const records = await api('/automations/schedules/' + url(p.scheduleId) + '/occurrences?limit=100');
          const record = items(records).find(r => r.id === p.id);
          display('核对轮次', el('p','text',[p.id,record?.plannedAt,record?.resultSummary,record?.error].filter(Boolean).join(' · ')));
        }, 'ghost btn-xs');
      })) : null,
      grid
    );
    if (/^#[0-9a-f]{6}$/i.test(useTheme)) grid.style.borderTop = '3px solid ' + useTheme;
    if (space.structure.cover) holder.prepend(el('p', 'muted', space.structure.cover));
    $('content').replaceChildren(holder);
  }

  return { draw, createProject, openRecord, sourceById };
};
