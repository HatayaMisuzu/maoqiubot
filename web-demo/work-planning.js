import { $, api, at, btn, confirmDialog, displayDialog, el, form, notice, phaseTone, resolveActiveContext, state } from './lib.js';
import { extensions } from './extensions.js';

const status = {
  draft: '草稿', ready: '准备执行', dispatching: '派发中', waiting_schedule: '等待计划触发', waiting_approval: '等待审批',
  todo: '待办', paused: '暂缓', waiting: '等待条件', queued: '已派发', running: '进行中',
  waiting_dependency: '等待依赖', awaiting_review: '待验收', waiting_input: '等待输入', completed: '完成',
  partial: '部分通过', blocked: '阻塞', failed: '失败', cancelled: '取消', archived: '已归档', uncertain: '待核对',
  pausing: '等当前运行结束后暂停', cancelling: '取消已请求，等待回执',
  active: '已启用', waiting_event: '等待事件', waiting_time: '等待时间', stopped: '已停止', budget_paused: '预算暂停'
};
const toOptions = labels => Object.entries(labels).map(([id, name]) => ({ id, name }));
const textList = text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const line = (label, value) => el('div', 'kv-row', el('span', 'kv-key', label), el('span', 'kv-val', value instanceof Node ? value : String(value ?? '未知')));
/** @param {string} raw @param {Record<string, string>} [labelMap] */
const statusBadge = (raw, labelMap = status) => el('span', 'badge' + (phaseTone(raw) ? ' ' + phaseTone(raw) : ''), labelMap[raw] || raw || '未知');
const blank = hint => el('p', 'muted', hint);
const actionsRow = (...children) => el('div', 'actions', ...children.filter(Boolean));
const card = (title, ...children) => el('article', 'record', el('div', 'record-head', el('strong', '', title)), ...children.filter(Boolean));
const badgeCard = (title, badgeNode, ...children) => el('article', 'record', el('div', 'record-head', el('strong', '', title), badgeNode), ...children.filter(Boolean));

function context() {
  const { thread } = resolveActiveContext();
  const main = thread?.instanceId === 'main' ? thread : state.mainThread;
  return { threadId: main?.id, projectId: main?.projectId ?? null,
    scope: state.projects.find(p => p.id === main?.projectId)?.name ?? '个人范围' };
}

function pluginEntry(title, reopen, advanced) {
  displayDialog(title, [blank('可从默认可选插件库安装并启用此功能。')], [
    btn('插件与 Skill', () => extensions(reopen), 'primary'),
    advanced ? btn('高级 Agent 设置', advanced, 'ghost') : null
  ]);
}

function linkToThread(label, id, actions) {
  return id ? btn(label, async () => {
    $('dialog').close();
    await actions.openThread(id);
  }, 'secondary btn-xs') : null;
}

function pages(page, total, go) {
  const { offset, limit, nextOffset } = page;
  if (total <= limit && !offset) return null;
  return actionsRow(
    offset > limit && btn('首页', () => go(0), 'ghost btn-xs'),
    offset > 0 && btn('上一页', () => go(Math.max(0, offset - limit)), 'secondary btn-xs'),
    el('span', 'muted', `第 ${Math.floor(offset / limit) + 1} / ${Math.ceil(total / limit)} 页`),
    nextOffset != null && btn('下一页', () => go(nextOffset), 'secondary btn-xs'),
    nextOffset != null && nextOffset + limit < total && btn('末页', () => go(Math.floor((total - 1) / limit) * limit), 'ghost btn-xs')
  );
}

/** @param {any} actions @param {boolean} [showArchived] @param {any} [ctx] @param {{offset?:number,snapshot?:string,group?:string,focus?:string}} [view] */
export async function openWorkboard(actions, showArchived = false, ctx = context(), view = {}) {
  const flags = await api('/workbench-features');
  if (!flags.workboard) return pluginEntry('任务与计划中心', () => openWorkboard(actions));
  if (!ctx.threadId) return notice('请先打开主聊会话', 'error');
  const request = data => api('/workboard', { ...data, threadId: ctx.threadId });
  const page = await request({ action: 'list', includeArchived: showArchived, offset: view.offset, limit: 50, snapshot: view.snapshot, group: view.group });
  const { items, counts, total, snapshot } = page;
  const go = offset => openWorkboard(actions, showArchived, ctx, { offset, snapshot, group: view.group });
  const list = () => go(page.offset);
  const show = async id => {
    const item = await request({ action: 'get', id });
    const d = item.details;
    const work = item.task || item.goal;
    const save = async (action, fields = {}) => {
      const response = await request({ action, id, expectedRevision: item.revision, ...fields });
      if (response?.reason) notice(response.reason, 'info');
      await show(id);
    };
    const move = (index, offset) => {
      const steps = [...d.steps];
      [steps[index], steps[index + offset]] = [steps[index + offset], steps[index]];
      return save('update', { details: { steps }, reason: '调整步骤顺序' });
    };
    const stepLabels = { todo: '待办', doing: '进行中', verified: '已核对', cancelled: '已取消' };
    const stepCard = (s, index) => badgeCard(s.title, statusBadge(s.state, stepLabels),
      s.executor ? line('执行者', s.executor) : null, s.acceptance ? line('验收条件', s.acceptance) : null,
      s.dependsOn.length ? line('依赖', s.dependsOn.map(key => d.steps.find(x => x.id === key)?.title || key).join('、')) : null,
      s.evidence ? blank(s.evidence) : null,
      actionsRow(index > 0 && btn('上移', () => move(index, -1), 'ghost btn-xs'),
        index < d.steps.length - 1 && btn('下移', () => move(index, 1), 'ghost btn-xs'),
        btn('更新步骤', () => form('更新步骤', [
          { key: 'title', label: '步骤', value: s.title, required: true },
          { key: 'state', label: '状态', value: s.state, options: toOptions(stepLabels) },
          { key: 'executor', label: '执行者', value: s.executor },
          { key: 'acceptance', label: '验收条件', value: s.acceptance },
          { key: 'evidence', label: '真实依据或取消原因', value: s.evidence, type: 'textarea' }
        ], '保存', values => save('update', { details: { steps: d.steps.map(step => step.id === s.id ? { ...step, ...values } : step) } }), { back: () => show(id) }), 'secondary btn-xs')));
    async function add() {
      form('添加步骤', [
        { key: 'title', label: '步骤', required: true },
        { key: 'executor', label: '执行者' }, { key: 'acceptance', label: '验收条件' },
        { key: 'dependsOn', label: '前置步骤', options: [{ id: '', name: '无' }, ...d.steps.map(s => ({ id: s.id, name: s.title }))] }
      ], '添加', v => save('update', { details: { steps: [...d.steps, { ...v, dependsOn: v.dependsOn ? [v.dependsOn] : [] }] } }),
      { back: () => show(id) });
    }
    const review = () => form('用户验收', d.criteria.flatMap((criterion, index) => [
      {
        key: 'm' + index,
        label: `验收结论 · ${criterion}`,
        value: 'met',
        options: [
          { id: 'met', name: '已满足（通过）' },
          { id: 'pending', name: '待补充（未通过）' }
        ]
      },
      {
        key: 'e' + index,
        label: `核对依据 · ${criterion}`,
        required: true,
        type: 'textarea',
        placeholder: '填写已核对的真实依据，或说明缺失/待补项'
      }
    ]), '保存验收', async values => save('review', { details: {
      runId: item.run?.id, checks: d.criteria.map((criterion, index) => {
        const evidence = String(values['e' + index] || '').trim();
        const met = values['m' + index] !== 'pending' && !evidence.startsWith('待补');
        return { criterion, evidence, met };
      })
    } }), { back: () => show(id), wide: true });
    displayDialog(d.title, [
      el('div', 'kv-list',
        line('计划状态', statusBadge(item.state)),
        line('运行状态', item.run?.status ? statusBadge(item.run.status) : el('span', 'badge', '未派发')),
        line('实际核对步骤', item.progress.verified + ' / ' + item.progress.total),
        item.nextStep ? line('下一步骤', item.nextStep.title) : null,
        item.progress.nextAction ? line('下一步', item.progress.nextAction) : null,
        line('后续托管', item.progress.continues ? '将按授权继续' : '未安排自动续行'),
        line('责任方', ({ owner: '我', host: '工作台' })[item.progress.responsible] ||
          state.instances.find(i => i.id === item.progress.responsible)?.name || item.progress.responsible),
        item.progress.remainingCalls != null ? line('剩余调用预算', item.progress.remainingCalls + ' 次') : null,
        item.progress.triggerAt ? line('下次检查', at(item.progress.triggerAt)) : null),
      d.objective ? el('p', '', d.objective) : null, d.notes ? blank(d.notes) : null,
      item.progress.blocker ? el('div', 'info-callout', item.progress.blocker) : null,
      d.criteria.length ? card('验收条件', ...d.criteria.map(c => el('p', '', c))) : null,
      ...d.steps.map(stepCard), btn('添加步骤', add, 'secondary btn-xs', 'plus'),
      item.receipts.length ? el('h3', '', '运行证据') : null,
      ...item.receipts.map(r => card(r.kind, blank(at(r.createdAt)), el('p', '', r.text))),
      item.edits.length ? el('details', 'form-advanced', el('summary', '', '计划变更'),
        ...item.edits.map(e => line(at(e.createdAt), e.actor + ' · ' + e.reason))) : null
    ], [
      linkToThread('打开工作会话', work?.workThreadId, actions),
      item.task && item.run?.status === 'completed' && ['awaiting_review', 'partial'].includes(item.task.status) && d.criteria.length
        ? btn('验收', review, 'primary') : null,
      item.progress.actions.includes('continue')
        ? btn('续接原任务', () => form('续接原任务', [
          { key: 'reason', label: '本次补做的工作', type: 'textarea', required: true },
          { key: 'instanceId', label: '工作会话', options: [{ id: '', name: '续接原会话' }, ...state.instances
            .filter(b => b.id !== 'main' && b.online).map(b => ({ id: b.id, name: '交接给 ' + (b.name || b.id) }))] }
        ], '确认续接', values => save('continue', { ...values, handoff: Boolean(values.instanceId), runId: item.run.id }), { back: () => show(id) }), 'secondary') : null,
      btn('编辑计划', () => editor(item), 'secondary'),
      !work && d.kind === 'task' && item.disposition === 'open' ? btn('手动派发', () => form('派发工作任务', [
        { key: 'instanceId', label: '执行者', options: [{ id: '', name: '按工作资源自动选择' }, ...state.instances
          .filter(b => b.id !== 'main' && b.online).map(b => ({ id: b.id, name: b.name || b.id }))] }
      ], '派发', v => save('dispatch', v), { back: () => show(id) }), 'secondary') : null,
      item.authorized ? btn('撤销托管', () => save('revoke'), 'secondary') : null,
      !item.authorized && !work && d.kind === 'task' && item.disposition === 'open' ? btn('授权托管', () => form('允许在空闲时执行', [
        { key: 'review', label: '交付验收', options: toOptions({ manual: '由用户核对', host: '自动验收' }) },
        { key: 'semanticReviewRouteId', label: '语义审阅工作资源 ID（可选）' },
        { key: 'archive', label: '通过后归档', options: toOptions({ no: '保留在已完成', yes: '自动归档' }) },
        { key: 'recover', label: '验收未通过', options: toOptions({ no: '等待核对', yes: '自动续接修复' }) },
        { key: 'handoff', label: '工作资源中断', options: toOptions({ no: '等待核对', yes: '允许已授权工作资源接手' }) }
      ], '授权此计划', v => save('authorize', { autoVerify: v.review === 'host', autoArchive: v.archive === 'yes', autoRecover: v.recover === 'yes',
        autoHandoff: v.handoff === 'yes', ...(v.review === 'host' && v.semanticReviewRouteId ? { semanticReviewRouteId: v.semanticReviewRouteId } : {}) }), { back: () => show(id) }), 'secondary') : null,
      item.disposition === 'open' ? btn('暂停', () => save('pause'), 'ghost') :
        item.disposition === 'paused' ? btn('恢复', () => save('resume'), 'ghost') : null,
      !['completed', 'cancelled', 'cancelling', 'archived'].includes(item.state) && item.disposition !== 'cancelled' ? btn('取消事项', async () => {
        if (await confirmDialog({ title: '取消事项', body: '关联运行会收到取消请求，实际停止状态以回执为准。', confirmLabel: '确认取消' })) await save('cancel');
      }, 'ghost') : null,
      item.disposition !== 'archived' ? btn('归档', () => save('archive'), 'ghost') : null
    ], { back: list, wide: true });
  };
  function editor(item) {
    const d = item?.details;
    form(item ? '编辑计划' : '新建事项', [
      { key: 'title', label: '标题', value: d?.title, required: true },
      { key: 'kind', label: '类型', value: d?.kind || 'task', options: toOptions({ task: '任务', memo: '备忘', idea: '想法' }) },
      { key: 'objective', label: '执行目标', type: 'textarea', value: d?.objective },
      { key: 'criteria', label: '验收条件（每行一项）', type: 'textarea', value: d?.criteria?.join('\n') },
      { key: 'acceptanceChecks', label: '自动验收规则 JSON 数组（可选；例如 {"criterion":"生成可读摘要","kind":"deliverable","format":"md","contains":["结论"],"minimum":{"headings":2}}）', type: 'textarea', value: d?.acceptanceChecks?.length ? JSON.stringify(d.acceptanceChecks, null, 2) : '', advanced: true },
      { key: 'notes', label: '备注', type: 'textarea', value: d?.notes },
      { key: 'next', label: '下一步', value: d?.next },
      { key: 'priority', label: '优先级', type: 'number', min: -10, max: 10, value: item?.priority ?? 0, advanced: true },
      { key: 'complexity', label: '复杂度', value: d?.complexity || 'routine', options: toOptions({ routine: '日常', complex: '复杂', critical: '关键' }), advanced: true },
      { key: 'taskType', label: '任务用途', value: d?.taskType, advanced: true },
      { key: 'capabilities', label: '所需能力（每行一项）', type: 'textarea', value: d?.capabilities?.join('\n'), advanced: true },
      { key: 'requiredTools', label: '必要工具（每行一项）', type: 'textarea', value: d?.requiredTools?.join('\n'), advanced: true },
      { key: 'maxCalls', label: '单次工作模型调用预算', type: 'number', min: 1, max: 1000, value: d?.maxCalls ?? 8, advanced: true },
      { key: 'allowPaid', label: '额外费用授权', value: d?.allowPaid ? 'on' : 'off',
        options: toOptions({ off: '仅使用已覆盖费用的资源', on: '允许使用登记为额外付费的渠道' }), advanced: true },
      { key: 'notBefore', label: '下次检查（含时区的 ISO 时间）', value: item?.notBefore, advanced: true },
      { key: 'taskId', label: '关联任务 ID', value: item?.taskId, advanced: true },
      { key: 'goalId', label: '关联目标 ID', value: item?.goalId, advanced: true }
    ], '保存', async v => {
      let acceptanceChecks = [];
      if (v.acceptanceChecks?.trim()) {
        try { acceptanceChecks = JSON.parse(v.acceptanceChecks); }
        catch { return notice('自动验收规则须为有效 JSON 数组。', 'error'); }
      }
      if (!Array.isArray(acceptanceChecks)) return notice('自动验收规则须为 JSON 数组。', 'error');
      const next = await request({ action: item ? 'update' : 'create', id: item?.id, expectedRevision: item?.revision,
        notBefore: v.notBefore, taskId: v.taskId, goalId: v.goalId, priority: Number(v.priority),
        details: { title: v.title, kind: v.kind, objective: v.objective, criteria: textList(v.criteria), acceptanceChecks,
          notes: v.notes, next: v.next, complexity: v.complexity, taskType: v.taskType, capabilities: textList(v.capabilities),
          requiredTools: textList(v.requiredTools),
          maxCalls: Number(v.maxCalls || 8), allowPaid: v.allowPaid === 'on' } });
      await show(next.id);
    }, { back: item ? () => show(item.id) : list, wide: true });
  }
  if (view.focus) return show(view.focus);
  const labels = { attention: '需要我处理', recovering: '自动恢复中', active: '执行中', todo: '待办与备忘', waiting: '等待与暂停', done: '已结束' };
  displayDialog('任务与计划中心', [
    el('div', 'section-heading-row',
      el('span', 'meta-pill', '作用范围 · ' + ctx.scope),
      el('small', 'muted', `共 ${total} 项`)
    ),
    page.refreshed ? blank('列表已变化，已返回首页。') : null,
    actionsRow(
      view.group && btn('全部事项', () => openWorkboard(actions, showArchived, ctx), 'ghost btn-xs'),
      ...Object.entries(labels).filter(([key]) => counts[key] || view.group === key).map(([key, label]) =>
        btn(label + ' ' + counts[key], () => openWorkboard(actions, showArchived, ctx, { group: key }), view.group === key ? 'primary btn-xs' : 'secondary btn-xs'))
    ),
    pages(page, total, go),
    ...Object.entries(labels).flatMap(([key, label]) => {
      const scoped = items.filter(item => item.group === key);
      return scoped.length ? [el('h3', '', `${label}（${counts[key]}）`), ...scoped.map(item => badgeCard(item.details.title,
        el('div', 'actions',
          item.authorized && item.progress.continues ? el('span', 'badge brand', '已授权托管') : null,
          item.state === 'completed' && item.task ? el('span', 'badge online', '已验收') : statusBadge(item.state)
        ),
        item.progress?.total ? el('small', 'muted', `已核对步骤 ${item.progress.verified} / ${item.progress.total}`) : null,
        item.progress.blocker ? blank(item.progress.blocker) : null,
        item.progress.nextAction ? blank('下一步 · ' + item.progress.nextAction) : null,
        actionsRow(btn('查看计划', () => show(item.id), 'secondary btn-xs'), linkToThread('工作会话', (item.task || item.goal)?.workThreadId, actions))))] : [];
    }),
    items.length ? null : blank(view.group ? '当前分类没有事项。' : '此范围还没有事项。')
  ], [btn('新建事项', () => editor(), 'primary', 'plus'), btn(showArchived ? '隐藏归档' : '查看归档', () => openWorkboard(actions, !showArchived, ctx), 'ghost'),
    btn('刷新', list, 'ghost')], { wide: true });
}

export async function openModelHub(actions, ctx = context(), offset = 0, snapshot = undefined) {
  const flags = await api('/workbench-features');
  if (!flags.modelHub) return pluginEntry('模型资源中心', () => openModelHub(actions), actions.openDesktopSettings);
  const request = data => api('/model-hub', { ...data, projectId: ctx.projectId, threadId: ctx.threadId });
  const [page, native, hostModels] = await Promise.all([
    request({ action: 'list', offset, limit: 25, snapshot }), api('/agent-models/overview'), api('/chat/models')
  ]);
  const { channels, routes, recent, verification, routeTotal, channelTotal, referencedChannels } = page;
  const go = position => openModelHub(actions, ctx, position, page.snapshot);
  const list = () => go(page.offset);
  const channelById = new Map([...channels, ...referencedChannels].map(ch => [ch.id, ch]));
  const ids = routes.map(route => route.details.research?.itemId).filter(Boolean);
  const researchItems = flags.workboard && ctx.threadId && ids.length
    ? (await api('/workboard', { action: 'list', threadId: ctx.threadId, includeArchived: true, ids })).items : [];
  const nativeStates = { unconfigured: '未绑定', saved: '已保存待应用', pending_apply: '运行中，等待空闲后应用',
    applied: '已应用', verified: '已实测验证', failed: '应用失败，须核对恢复状态' };
  const nativeInstances = native.instances.filter(plan => plan.nodeId === 'local' && plan.online);
  const capabilityLabels = { text: '文本', code: '代码', reasoning: '推理', research: '研究', tools: '工具',
    long_context: '长上下文', vision: '图片', structured: '结构化输出', native_collaboration: '原生协作' };
  const channelEditor = channel => {
    const d = channel?.details ?? {};
    const number = (key, label) => ({ key, label, type: 'number', min: 1, value: d[key], advanced: true });
    form(channel ? '编辑资源渠道' : '登记资源渠道', [
      { key: 'name', label: '渠道名称', required: true, value: d.name },
      { key: 'source', label: '渠道来源', value: d.source },
      { key: 'sourceUrl', label: '公开来源链接', value: d.sourceUrl },
      { key: 'entitlement', label: '套餐或账户权益', value: d.entitlement },
      { key: 'quotaOwner', label: '共享额度归属（同一账户或权益填写相同标识）', value: d.quotaOwner, advanced: true },
      { key: 'purpose', label: '用途', options: toOptions({ primary: '主力', opportunity: '机会', reserve: '备用' }), value: d.purpose || 'reserve' },
      { key: 'state', label: '状态', options: toOptions({ candidate: '待核验', available: '允许派发', disabled: '已停用' }), value: d.state || 'candidate' },
      { key: 'expiresAt', label: '到期时间（含时区的 ISO 时间）', value: d.expiresAt },
      { key: 'startsAt', label: '生效时间（含时区的 ISO 时间）', value: d.startsAt, advanced: true },
      { key: 'timezone', label: '渠道时区', value: d.timezone || 'Asia/Shanghai', advanced: true },
      { key: 'unit', label: '额度单位', options: toOptions({ runs: '运行数', calls: '请求数', tokens: 'Token' }), value: d.unit || 'runs', advanced: true },
      { key: 'reset', label: '额度重置', options: toOptions({ rolling: '滚动窗口或累计', daily: '每天零时', monthly: '每月首日零时' }), value: d.reset || 'rolling', advanced: true },
      number('limit', '额度上限'), number('windowHours', '滚动窗口小时数'), number('concurrency', '并发'),
      number('rpm', 'RPM'), number('tpm', 'TPM'), number('sessionCalls', '每会话模型调用数'),
      { key: 'paid', label: '渠道费用', value: d.paid ? 'yes' : 'no',
        options: toOptions({ no: '费用已覆盖', yes: '会产生额外费用' }), advanced: true },
      { key: 'notes', label: '使用限制与备注', type: 'textarea', value: d.notes }
    ], '保存', async v => {
      const more = Object.fromEntries(['limit','windowHours','concurrency','rpm','tpm','sessionCalls'].map(k => [k, v[k] ? Number(v[k]) : null]));
      await request({ action: 'channel', id: channel?.id, expectedRevision: channel?.revision, details: { ...v, ...more, paid: v.paid === 'yes' } });
      await list();
    }, { back: list, wide: true, description: '共享额度归属仅按明确登记关联。同一归属的渠道共享计量与额度规则；未知上游余额不会视为无限额度。' });
  };
  const setupApi = async channel => {
    const { activeId, models } = await api('/chat/models');
    const known = models.filter(m => m.id !== activeId && m.model && !m.id.startsWith('plugin:'));
    if (!known.length) return notice('请先在模型设置中保存独立工作模型和凭据。', 'info');
    form('测试并绑定工作 API', [
      { key: 'name', label: '组合名称', required: true },
      { key: 'modelRef', label: '已保存的工作模型', options: known.map(m => ({ id: m.id, name: m.name })) },
      { key: 'instanceId', label: '执行实例', options: [{ id: '', name: '创建或复用该模型的 API Bot' },
        ...state.instances.filter(b => b.id !== 'main' && b.online).map(b => ({ id: b.id, name: b.name }))] }
    ], '探测并绑定', async v => {
      const result = await request({ action: 'provision', channelId: channel.id, details: { ...v, createApiBot: !v.instanceId } });
      notice(result.ok ? '探测通过，工作组合已绑定' : result.reason, result.ok ? 'info' : 'error');
      if (result.ok) await list();
    }, { back: list });
  };
  const showNativeResult = (result, channel) => {
    const c = result.configuration;
    displayDialog(result.ok ? '原生资源核对结果' : '原生配置尚未生效', [
      line('实例', result.instanceId), line('供应商', result.providerId),
      c ? line('配置状态', nativeStates[c.applyState] || c.applyState) : null,
      c?.message ? blank(c.message) : null,
      c?.rolledBack ? line('失败恢复', '已回滚到原配置') : null,
      c?.recoveryRequired ? line('失败恢复', '自动回滚未完成，实例已隔离；请在高级 Agent 设置核对恢复') : null,
      c?.busyInstances?.length ? line('等待实例', c.busyInstances.join('、')) : null,
      result.state === 'pending_apply' ? blank('配置已保存，等待现有运行结束后应用；尚未登记新组合。空闲后刷新并重新发现目录。') : null,
      result.route ? line('工作组合', result.route.details.name) : null,
      result.currentModel ? line('会话当前模型', result.currentModel) : null,
      result.currentEffort ? line('会话推理强度', result.currentEffort) : null,
      ...(result.models || []).map(model => line(model.label || model.id,
        model.id + (model.supportedEfforts?.length ? ' · ' + model.supportedEfforts.join('、') : ''))),
      result.ok ? blank('本次仅核对真实原生目录和配置，尚不证明推理能力；调用数、Token、费用和账户余额以实际回执为准，缺失项保持未知。') : null
    ], [
      result.ok && !result.route ? btn('登记已发现组合', () => form('登记原生工作组合', [
        { key: 'name', label: '组合名称', value: state.instances.find(b => b.id === result.instanceId)?.name, required: true },
        { key: 'modelRef', label: '本次真实会话模型', value: result.currentModel,
          options: result.models.map(model => ({ id: model.id, name: model.label || model.id })) },
        { key: 'effort', label: '推理强度（可选，须为所选模型支持的值）', advanced: true },
        { key: 'taskTypes', label: '允许的任务用途（每行一项）', type: 'textarea', advanced: true }
      ], '登记组合', async v => {
        notice('正在重新核对原生目录并登记组合…', 'info');
        const next = await request({ action: 'provision_native', channelId: channel.id,
          details: { ...v, instanceId: result.instanceId, providerId: result.providerId, taskTypes: textList(v.taskTypes) } });
        showNativeResult(next, channel);
      }, { back: () => showNativeResult(result, channel) }), 'primary') : null,
      btn('刷新资源中心', list, 'secondary'),
      c?.recoveryRequired ? btn('高级 Agent 设置', actions.openDesktopSettings, 'ghost') : null
    ], { back: list });
  };
  const nativeConfiguration = (channel, plan, route) => {
    const providers = native.providers.filter(provider => provider.adapterKey === plan.adapterKey && provider.enabled);
    if (!providers.length) return notice('此实例尚无可用供应商，请通过高级 Agent 设置保存供应商与安全凭据。', 'info');
    form('配置并登记原生资源', [
      { key: 'providerId', label: '已保存的兼容供应商', value: route?.details.providerId || plan.savedIntent?.providerId || plan.activeProviderId,
        options: providers.map(provider => ({ id: provider.id, name: provider.name })) },
      { key: 'name', label: '组合名称', value: route?.details.name || plan.instanceName, required: true },
      { key: 'modelRef', label: '准确模型 ID（留空使用真实会话当前模型）', value: route?.details.modelRef, advanced: true },
      { key: 'effort', label: '推理强度（须为真实会话支持的值）', value: route?.details.effort, advanced: true },
      { key: 'taskTypes', label: '允许的任务用途（每行一项）', value: route?.details.taskTypes?.join('\n'), type: 'textarea', advanced: true },
      { key: 'restrictions', label: '执行限制', value: route?.details.restrictions, type: 'textarea', advanced: true }
    ], '应用并登记', async v => {
      notice('正在应用原生配置并读取真实目录…', 'info');
      const result = await request({ action: 'configure_native', channelId: channel.id, id: route?.id,
        expectedRevision: route?.revision, details: { ...v, instanceId: plan.instanceId,
          enabled: route ? route.details.enabled : true, taskTypes: textList(v.taskTypes) } });
      showNativeResult(result, channel);
    }, { back: list, description: plan.instanceName + '：复用现有 Agent 配置、待生效与失败回滚流程。忙实例会等待；登记时只接受真实会话目录中的模型。' });
  };
  const setupNative = (channel, configure) => {
    if (!nativeInstances.length) return notice('当前没有在线的本地原生实例，请先在高级 Agent 设置核对连接器与实例。', 'info');
    form(configure ? '选择原生执行实例' : '发现原生资源', [
      { key: 'instanceId', label: '原生执行实例', options: nativeInstances.map(plan => ({
        id: plan.instanceId, name: plan.instanceName + ' · ' + plan.adapterKey + (plan.busy ? '（运行中）' : '')
      })) }
    ], configure ? '下一步' : '读取真实目录', async v => {
      const plan = nativeInstances.find(item => item.instanceId === v.instanceId);
      if (configure) return nativeConfiguration(channel, plan);
      notice('正在通过原生会话读取目录，不发起模型推理…', 'info');
      showNativeResult(await request({ action: 'discover_native', details: { instanceId: v.instanceId } }), channel);
    }, { back: list, description: '沿用现有工作实例。目录发现需要空闲实例，不会抢占正在执行的工作。' });
  };
  const researchEditor = route => {
    const d = route.details.research;
    if (!flags.workboard || !ctx.threadId) return notice('请先启用任务与计划中心并打开所在范围的主聊。', 'info');
    form('能力研究设置', [
      { key: 'enabled', label: '公开资料研究授权', value: d?.enabled ? 'on' : 'off',
        options: toOptions({ off: '停止新增研究任务', on: '授权使用工作资源研究' }) },
      { key: 'capabilities', label: '研究能力（每行一项能力代码）', value: (d?.capabilities || ['text']).join('\n'), type: 'textarea', required: true },
      { key: 'maxCalls', label: '研究任务模型调用预算', value: d?.maxCalls ?? 8, type: 'number', min: 1, max: 1000, advanced: true }
    ], '保存研究设置', async v => {
      await request({ action: 'research', id: route.id, expectedRevision: route.revision,
        details: { enabled: v.enabled === 'on', capabilities: textList(v.capabilities), maxCalls: Number(v.maxCalls) } });
      await list();
    }, { back: list, description: '使用已授权工作资源搜索、读取并归档公开来源，无适用资源时等待。关闭只停止新增研究；已有任务请在任务与计划中心暂停或取消。能力代码：' + Object.keys(capabilityLabels).join('、') });
  };
  const addSource = route => form('登记能力证据', [
    { key: 'kind', label: '来源类型', options: toOptions({ official: '官方', independent: '独立评测', community: '社区', user: '用户说明' }) },
    { key: 'url', label: '原始链接' },
    { key: 'publishedAt', label: '原始发布日期（含时区的 ISO 时间）' },
    { key: 'expiresAt', label: '证据失效时间（含时区的 ISO 时间）' },
    { key: 'capability', label: '能力', options: toOptions({ text: '文本', code: '代码', reasoning: '推理', research: '研究', tools: '工具', long_context: '长上下文', vision: '图片', structured: '结构化输出', native_collaboration: '原生协作' }) },
    { key: 'result', label: '结果', options: toOptions({ unknown: '待确认', pass: '通过', fail: '失败' }) },
    { key: 'conditions', label: '运行环境及评测条件' },
    { key: 'conclusion', label: '原文依据、限制及适用范围', required: true, type: 'textarea' }
  ], '保存证据', async details => {
    await request({ action: 'evidence', id: route.id, expectedRevision: route.revision,
      details: { ...details, version: route.details.modelVersion } });
    await list();
  }, { back: list });
  const probe = (route, capability) => async () => {
    const permitted = await confirmDialog({ title: '发起工作模型探测', body: '探测按实际模型请求消耗渠道额度；工具调用探测可能需要多次请求。', confirmLabel: '发起探测' });
    if (!permitted) return;
    const result = await request({ action: 'probe', id: route.id, expectedRevision: route.revision, details: { capability } });
    notice(result.ok ? '专项探测通过' : result.reason, result.ok ? 'info' : 'error');
    await list();
  };
  const routeEditor = (route, channelId) => {
    const d = route?.details ?? {};
    form(route ? '编辑工作组合' : '登记工作组合', [
      { key: 'name', label: '组合名称', required: true, value: d.name },
      { key: 'instanceId', label: '执行实例', required: true, value: d.instanceId,
        options: [{ id: '', name: '选择已有实例' }, ...state.instances.filter(b => b.id !== 'main').map(b => ({ id: b.id, name: b.name || b.id }))] },
      { key: 'modelRef', label: '宿主模型配置 ID（原生 Agent 填模型 ID）', required: true, value: d.modelRef },
      { key: 'modelVersion', label: '准确上游模型 ID', required: true, value: d.modelVersion },
      { key: 'providerId', label: '原生 Agent 供应商 ID', value: d.providerId },
      { key: 'effort', label: '原生 Agent 推理强度', value: d.effort, advanced: true },
      { key: 'enabled', label: '调度', value: d.enabled ? 'on' : 'off', options: toOptions({ off: '暂停', on: '启用' }) },
      { key: 'taskTypes', label: '允许的任务用途（每行一项）', value: d.taskTypes?.join('\n'), type: 'textarea' },
      { key: 'restrictions', label: '执行限制', value: d.restrictions, type: 'textarea' },
      { key: 'recheckHours', label: '自动文本探测间隔（小时，留空停用）', value: d.recheckHours, type: 'number', min: 1, max: 2160, advanced: true }
    ], '保存', async v => {
      await request({ action: 'route', id: route?.id, channelId, expectedRevision: route?.revision,
        details: { ...v, taskTypes: textList(v.taskTypes), enabled: v.enabled === 'on', recheckHours: v.recheckHours ? Number(v.recheckHours) : null } });
      await list();
    }, { back: list, wide: true });
  };
  const channelStateLabels = { candidate: '待核验', available: '已启用', disabled: '已停用' };
  const enabledRoutesCount = page.counts.enabled;
  displayDialog('模型资源中心', [
    el('div', 'section-heading-row',
      el('span', 'meta-pill', '作用范围 · ' + ctx.scope),
      el('small', 'muted', '用量与余额仅展示真实回执，缺失项保持未知')
    ),
    el('div', 'kpi-strip',
      el('div', 'kpi-card', el('small', '', '资源渠道'), el('strong', '', String(channelTotal))),
      el('div', 'kpi-card', el('small', '', '启用工作组合'), el('strong', '', `${enabledRoutesCount} / ${routeTotal}`)),
      el('div', 'kpi-card', el('small', '', '近期运行'), el('strong', '', String(recent.length)))
    ),
    page.refreshed ? blank('资源配置已变化，已返回首页。') : null,
    pages(page, Math.max(channelTotal, routeTotal), go),
    channels.length ? el('h3', '', `资源渠道（${channelTotal}）`) : null,
    ...channels.map(ch => badgeCard(ch.details.name,
      statusBadge(ch.details.state, channelStateLabels),
      el('div', 'kv-list',
        line('有效期', ch.details.expiresAt ? at(ch.details.expiresAt) : '未提供'),
        line('额度上限', ch.details.limit == null ? '未知' : ch.details.limit + ' ' + ch.details.unit),
        line('API 请求观测', ch.observed.calls + ' 次' + (ch.observed.callsKnown ? '' : '；原生逐次请求数未知')),
        line('原生运行观测', ch.observed.nativeRuns + ' 次运行（不等于模型请求数）'),
        line('上游 Token', !ch.observed.calls && !ch.observed.nativeRuns ? '尚无本地调用记录' :
          ch.observed.tokensKnown ? ch.observed.tokens + '（完整用量回执）' :
          '总量未知；' + ch.observed.reported + ' 笔用量回执，账本包含保守预留'),
        line('上游账户余额', '未知；本地观测不包含账户在工作台之外的消耗')
      ),
      el('details', 'tech-fold',
        el('summary', '', '额度归属、周期与执行约束'),
        el('div', 'kv-list',
          line('额度归属', ch.details.quotaOwner ? ch.details.quotaOwner + '（关联渠道合并计量）' : '独立登记，未关联共享权益'),
          line('额度周期', { rolling: '滚动窗口或累计', daily: '每天零时', monthly: '每月首日零时' }[ch.details.reset || 'rolling'] +
            (ch.details.windowHours ? ' · ' + ch.details.windowHours + ' 小时' : '') + ' · ' + ch.details.timezone),
          [ch.details.concurrency != null && '并发 ' + ch.details.concurrency, ch.details.rpm != null && 'RPM ' + ch.details.rpm,
            ch.details.tpm != null && 'TPM ' + ch.details.tpm, ch.details.sessionCalls != null && '每会话请求 ' + ch.details.sessionCalls]
            .some(Boolean) ? line('执行约束', [ch.details.concurrency != null && '并发 ' + ch.details.concurrency,
              ch.details.rpm != null && 'RPM ' + ch.details.rpm, ch.details.tpm != null && 'TPM ' + ch.details.tpm,
              ch.details.sessionCalls != null && '每会话请求 ' + ch.details.sessionCalls].filter(Boolean).join(' · ')) : null
        )
      ),
      ch.details.notes ? blank(ch.details.notes) : null,
      actionsRow(!ctx.projectId && btn('编辑渠道', () => channelEditor(ch), 'secondary btn-xs'),
        !ch.details.paid && ch.details.state !== 'disabled' && btn('测试并绑定工作 API', () => setupApi(ch), 'secondary btn-xs'),
        ch.details.state !== 'disabled' && btn('发现原生资源', () => setupNative(ch, false), 'secondary btn-xs'),
        ch.details.state !== 'disabled' && btn('配置并登记原生', () => setupNative(ch, true), 'secondary btn-xs'),
        btn('登记工作组合', () => routeEditor(null, ch.id), 'ghost btn-xs')))),
    native.instances.length ? el('details', 'form-advanced', el('summary', '', '原生配置状态'),
      ...native.instances.map(plan => badgeCard(plan.instanceName, statusBadge(plan.status, nativeStates),
        line('当前生效供应商', plan.activeProviderId || '未知'),
        plan.savedIntent?.hasUnappliedChanges ? line('待应用供应商', plan.savedIntent.providerId || '未知') : null,
        plan.busy ? blank('实例正在工作；配置应用沿用待生效策略，目录发现需等待空闲。') : null,
        plan.isolatedReason ? line('恢复隔离原因', plan.isolatedReason) : null,
        plan.status === 'failed' && !plan.isolatedReason ? blank('上次应用失败，请核对当前生效配置；可在高级 Agent 设置查看回滚与诊断。') : null))) : null,
    routes.length ? el('h3', '', `工作组合（${routeTotal}）`) : null,
    ...routes.map(route => {
      const check = verification.find(v => v.routeId === route.id);
      const instance = state.instances.find(item => item.id === route.details.instanceId);
      const instanceDisplay = instance?.name && instance.name !== route.details.instanceId
        ? `${instance.name} (${route.details.instanceId})`
        : route.details.instanceId;
      const model = hostModels.models.find(item => item.id === route.details.modelRef);
      const apiBot = !route.details.providerId && instance?.adapterKey === 'subbot';
      const plan = native.instances.find(item => item.instanceId === route.details.instanceId);
      const research = route.details.research;
      const item = researchItems.find(item => item.id === research?.itemId);
      return badgeCard(route.details.name,
      el('span', 'badge ' + (route.details.enabled ? 'online' : ''), route.details.enabled ? '已启用' : '暂停'),
      el('div', 'kv-list',
        line('所属渠道', channelById.get(route.channelId)?.details.name || route.channelId),
        line('常规任务（不额外付费）', check?.dispatchable ? '当前可派发' : '当前不可派发'),
        ...(page.history ?? []).filter(h => h.routeId === route.id).map(h =>
          line((h.taskType || '未分类') + ' · ' + h.version + ' · ' + h.adapter,
            '首次验收 ' + h.firstPassed + '/' + h.firstAttempts + ' · 返工 ' + h.rework +
            ' · 工具成功 ' + h.successes + '/' + h.tools + ' · 用量缺失 ' + h.missing + '/' + h.calls +
            ' · 每项通过计价 ' + (h.costPerPass == null ? '未知' : h.costPerPass.toPrecision(4) + ' ' + h.currency + '（按登记单价）'))),
        line('实际绑定要求', route.details.modelVersion + ' · ' + instanceDisplay),
        plan ? line('原生配置', statusBadge(plan.status, nativeStates)) : null,
        line('待核验能力', check?.pending.map(cap => capabilityLabels[cap] || cap).join('、') || '无'),
        check?.reason ? line('等待或不可调度原因', check.reason) : null,
        check?.conflicts.length ? line('冲突或失败', check.conflicts.map(cap => capabilityLabels[cap] || cap).join('、')) : null,
        line('能力研究授权', research?.enabled ? '已授权工作资源' : '未授权新增研究'),
        research ? line('研究范围', research.capabilities.map(cap => capabilityLabels[cap] || cap).join('、') + ' · 调用预算 ' + research.maxCalls) : null,
        item ? line('研究任务状态', (status[item.state] || item.state) + (item.authorized ? ' · 已授权托管' : ' · 未托管')) : null,
        item?.waitReason ? line('研究等待原因', item.waitReason) : null,
        item?.notBefore ? line('研究下次检查', at(item.notBefore)) : null
      ),
      research?.enabled && !item ? blank(!flags.workboard ? '研究等待启用任务与计划中心。' :
        research.itemId ? '关联研究任务不在当前列表，可到任务与计划中心核对。' : '尚无关联研究任务，宿主会按证据缺失或过期情况创建。') : null,
      ...route.details.evidence.slice(-8).reverse().map(e => {
        const label = [e.kind, e.version, e.capability, e.result, at(e.at)].join(' · ');
        const source = e.url ? el('a', 'text-link', '查看来源') : null;
        if (source) { source.href = e.url; source.target = '_blank'; source.rel = 'noopener noreferrer'; }
        return card(label, e.publishedAt ? line('原始发布日期', at(e.publishedAt)) : null,
          e.conditions ? blank(e.conditions) : null, el('p', '', e.conclusion), source);
      }),
      actionsRow(btn('编辑工作组合', () => routeEditor(route, route.channelId), 'secondary btn-xs'),
        plan && btn('配置原生组合', () => nativeConfiguration(channelById.get(route.channelId), plan, route), 'secondary btn-xs'),
        btn('登记能力证据', () => addSource(route), 'secondary btn-xs'),
        btn('能力研究', () => researchEditor(route), 'secondary btn-xs'),
        research?.itemId && btn('查看研究任务', () => openWorkboard(actions, true, ctx, { focus: research.itemId }), 'ghost btn-xs'),
        !route.details.providerId && btn('探测文本', probe(route, 'text'), 'secondary btn-xs'),
        apiBot && model?.structured && btn('探测结构化输出', probe(route, 'structured'), 'secondary btn-xs'),
        apiBot && model?.tools && btn('探测工具调用', probe(route, 'tools'), 'secondary btn-xs')));
    }),
    recent.length ? el('h3', '', `近期工作运行（${recent.length}）`) : null,
    ...recent.map(run => badgeCard(run.reportedModel || run.modelVersion || run.routeId,
      statusBadge(run.taskStatus || run.status),
      blank(run.reason.text),
      el('div', 'kv-list',
        line('运行与验收', (status[run.status] || run.status) + ' · ' + (status[run.taskStatus] || run.taskStatus)),
        line('模型请求计数', ['subbot', 'model-api'].includes(state.instances.find(item => item.id ===
          run.instanceId)?.adapterKey) ? run.calls : '未知（原生运行不等于模型请求数）'),
        line('上游 Token', run.totalTokens == null ? '未知（无上游回执）' : run.totalTokens)
      ),
      actionsRow(btn('查看任务', async () => { $('dialog').close(); await actions.openTask(run.taskId); }, 'secondary btn-xs'),
        run.taskStatus === 'completed' && btn('登记实测证据', async () => { await request({ action: 'verify_run', runId: run.runId }); await list(); }, 'secondary btn-xs')))),
    !channelTotal ? blank('还没有可查看的渠道。可在个人主聊说明资源用途、有效期与限制，请毛球登记。') : null
  ], [
    !ctx.projectId ? btn('登记渠道', () => channelEditor(), 'primary', 'plus') : null,
    btn('刷新', list, 'ghost'),
    btn('让毛球管理资源', () => { $('dialog').close(); return actions.promptMainBot('请帮我管理工作模型资源，先查看当前工作配置与渠道。', ctx.threadId); }, 'secondary'),
    btn('高级 Agent 设置', actions.openDesktopSettings, 'ghost')
  ], { wide: true });
}

export async function openRoleDetails(bot, actions, back) {
  const ctx = context();
  const candidates = [...state.threads, state.mainThread].filter(Boolean);
  const threadId = bot.personalScope && !ctx.projectId ? state.mainThread?.id : candidates.find(t =>
    t.instanceId === 'main' && bot.projectIds?.includes(t.projectId) && (!ctx.projectId || t.projectId === ctx.projectId))?.id;
  if (!threadId) return notice('请先打开岗位所在项目的主聊', 'error');
  const request = data => api('/subbot-roles', { ...data, threadId, botId: bot.id });
  const { role, schedule, experiences, history, runs } = await request({ action: 'get' });
  const reopen = () => openRoleDetails(bot, actions, back);
  if (!role) return displayDialog('岗位档案', [blank('此范围尚未初始化长期岗位。')], [
    btn('让毛球初始化岗位', () => {
      $('dialog').close();
      return actions.promptMainBot('请为现有小毛球「' + bot.displayName + '」初始化长期岗位，ID 为 ' + bot.id + '。先核对当前岗位范围与工作资源。', threadId);
    }, 'primary')
  ], { back });
  const d = role.details;
  const update = async (action, fields) => {
    await request({ action, expectedRevision: role.revision, ...fields });
    await reopen();
  };
  displayDialog(d.name + ' · 岗位档案', [
    line('当前版本', role.revision), line('日程', schedule ? schedule.state + (schedule.nextRunAt ? ' · ' + at(schedule.nextRunAt) : '') : '无'),
    line('自动记录成长线索', d.growth ? '启用' : '暂停'), el('p', '', d.mission),
    card('岗位工作流', ...d.workflow.map(step => el('p', '', step))),
    d.prompt ? card('岗位补充方法', el('p', '', d.prompt)) : null,
    d.knowledge.length ? card('专业知识与资料', ...d.knowledge.map(entry => el('p', '', entry))) : null,
    d.trial ? line('当前试用资产', (d.trial.assets || ['workflow']).join('、')) : null,
    card('交付与验收', el('p', '', d.deliverable), ...d.criteria.map(c => el('p', '', c))),
    card('工具与来源', line('工具', d.tools.join('、') || '无'), line('Skill', d.skills.join('、') || '无'),
      ...d.channels.map(c => line(c.name, c.url))),
    ...runs.map(r => card('自动任务 · ' + r.status, line('岗位版本', r.revision), line('实际调用', r.modelCalls),
      line('工具成功 / 失败', r.successfulTools + ' / ' + r.failedTools), blank(r.occurrenceId))),
    ...experiences.map(e => card(e.title, blank(e.stage + ' · ' + at(e.updatedAt)), el('p', '', e.summary), e.sourceRef ? blank(e.sourceRef) : null)),
    history.length ? el('details', 'form-advanced', el('summary', '', '岗位版本记录'),
      ...history.map(x => line('v' + x.revision + ' · ' + at(x.createdAt), x.reason))) : null
  ], [
    linkToThread('打开岗位工作会话', schedule?.workThreadId, actions),
    btn(d.active ? '暂停岗位' : '恢复岗位', () => update(d.active ? 'pause' : 'resume', {}), 'secondary'),
    !d.trial ? btn(d.growth ? '暂停成长' : '恢复成长', () => update('growth', { enabled: !d.growth }), 'ghost') :
      btn('撤回试用', () => update('revert', { reason: '用户从岗位界面撤回试用' }), 'secondary'),
    btn('记录反馈', () => form('岗位反馈', [
      { key: 'title', label: '标题', required: true }, { key: 'feedback', label: '实际成果或障碍', required: true, type: 'textarea' }
    ], '保存', v => update('feedback', v), { back: reopen }), 'secondary')
  ], { back, wide: true });
}
