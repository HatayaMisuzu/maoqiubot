import {
  $, api, at, btn, confirmDialog, displayDialog, downloadDeliverable, el, form,
  items, notice, phase, state, url
} from './lib.js';
import { renderMarkdown } from './markdown.js';
import { openRoleDetails } from './work-planning.js';

const lifecycleLabels = {
  persistent: '长期保留',
  ephemeral: '临时会话'
};

const specCategoryLabels = {
  requirement: '需求规格',
  constraint: '硬性约束',
  decision: '权威决策',
  acceptance: '验收标准'
};

const memoryKindLabels = {
  fact: '事实',
  experience: '经验',
  preference: '偏好',
  todo: '待办',
  handoff: '交接'
};

const msgKindLabels = {
  assign: '任务派发',
  progress: '进展汇报',
  question: '澄清追问',
  reply: '回复',
  handoff: '工作交接',
  blocked: '阻塞上报',
  delivery: '成果交付',
  review: '验收意见',
  completed: '已完成',
  user_override: '用户直达优先',
  supervision: '毛球监督'
};

const subbotAssignableTools = [
  ['tool_catalog_search', '工具目录按需检索'],
  ['tool_schema_read', '读取工具 Schema'],
  ['project_spec_manage', '读取项目共享规范'],
  ['bot_memory_manage', '读写专属隔离记忆'],
  ['bot_message_send', '发送协作消息'],
  ['bot_messages_list', '查看协作消息'],
  ['home_search', '检索毛球之家资料'],
  ['home_get', '读取毛球之家条目'],
  ['home_record_save', '写入普通笔记/交接/待办'],
  ['local_files_list', '浏览授权本地目录'],
  ['local_files_read', '读取授权本地文件'],
  ['local_files_search', '全文检索授权文件'],
  ['local_files_write', '新建授权本地文件'],
  ['local_files_edit', '精确编辑授权本地文件'],
  ['data_process', '结构化数据处理 (CSV/JSON)'],
  ['document_read', '提取附件或授权文件的文档内容'],
  ['document_convert', '转换、渲染并登记文档交付物'],
  ['deliverable_create', '生成交付物 (MD/DOCX/PDF/XLSX)'],
  ['deliverable_update', '更新交付物版本'],
  ['deliverable_verify', '核验交付物完整性'],
  ['deliverable_list', '列出项目交付物'],
  ['task_list', '查看任务列表'],
  ['task_progress', '查看任务进度'],
  ['task_delegate', '向允许的 Bot 委派任务'],
  ['history_search', '检索本小毛球历史'],
  ['history_read', '读取本小毛球历史'],
  ['utility_clock', '查询系统时间'],
  ['utility_calculate', '数学计算']
];

const defaultToolSet = new Set([
  'tool_catalog_search', 'tool_schema_read', 'project_spec_manage', 'bot_memory_manage',
  'bot_message_send', 'bot_messages_list', 'home_search', 'home_get',
  'local_files_list', 'local_files_read', 'local_files_search', 'data_process',
  'deliverable_create', 'deliverable_update', 'deliverable_verify', 'deliverable_list',
  'task_list', 'task_progress', 'history_search', 'history_read', 'utility_clock', 'utility_calculate'
]);

const yesNo = [{ id: 'off', name: '关闭' }, { id: 'on', name: '开启' }];

function checkboxGroup(legend, options, selectedSet) {
  const fs = el('fieldset', 'checkbox-grid', el('legend', '', legend));
  for (const [value, label] of options) {
    const input = el('input');
    input.type = 'checkbox';
    input.value = value;
    input.checked = selectedSet.has(value);
    fs.append(el('label', 'checkbox-item', input, el('span', '', label)));
  }
  return fs;
}

function checkedValues(fieldset) {
  return Array.from(fieldset.querySelectorAll('input:checked'), i => i.value);
}

function allowedPluginOptions(pluginState, previous = []) {
  const allowed = (pluginState.plugins || []).filter(p => p.id !== 'builtin-tools' && p.subbotAssignable !== false && (p.enabled || previous.includes(p.id)));
  return {
    plugins: allowed.map(p => [p.id, p.current?.manifest?.name || p.id]),
    tools: allowed.filter(p => p.mcp).flatMap(p => p.tools.map(name => [name, name]))
  };
}

function modelLabel(m) {
  const status = m.disabled ? '（已停用）' : '';
  return `${m.name}${status}`;
}

export async function openCreateSubbotDialog(actions, opts = {}) {
  const [modelsRes, pluginsRes, policy] = await Promise.all([
    api('/chat/models'),
    api('/chat/plugins').catch(() => ({ plugins: [] })),
    api('/chat/policy').catch(() => ({ readRoots: [], writeRoots: [] }))
  ]);
  const modelOptions = (modelsRes.models || []).map(m => ({ id: m.id, name: modelLabel(m) }));
  const activeModelName = (modelsRes.models || []).find(m => m.id === modelsRes.activeId)?.name || modelsRes.activeId;

  const ui = form('新建小毛球（内部子 Bot）', [
    { key: 'displayName', label: '名称', required: true, placeholder: '例如 文档小毛球 / 调研助手 / 数据分析员' },
    { key: 'rolePrompt', label: '职责与角色设定', type: 'textarea', required: true, placeholder: '说明这个小毛球负责什么工作、输出格式和工作边界' },
    {
      key: 'lifecyclePolicy',
      label: '生命周期策略',
      options: Object.entries(lifecycleLabels).map(([id, name]) => ({ id, name })),
      value: 'persistent'
    },
    {
      key: 'modelMode',
      label: '模型来源',
      options: [
        { id: 'inherit', name: `跟随毛球当前主模型（当前：${activeModelName}）` },
        { id: 'explicit', name: '独立指定模型' }
      ],
      value: 'inherit'
    },
    {
      key: 'modelId',
      label: '指定模型（仅独立指定时生效）',
      options: modelOptions.length ? modelOptions : [{ id: 'codex', name: '本机 Codex' }],
      value: modelsRes.activeId || 'codex'
    },
    { key: 'personalScope', label: '允许在个人范围运行', options: yesNo, value: opts.projectId ? 'off' : 'on' },
    { key: 'allowHomeRead', label: '允许读取项目资料（毛球之家）', options: yesNo, value: 'on', advanced: true },
    { key: 'allowHomeWrite', label: '允许写入普通笔记/交接/待办', options: yesNo, value: 'off', advanced: true },
    { key: 'allowExternalShare', label: '允许按授权使用外部模型和网络工具', options: yesNo, value: 'on', advanced: true },
    { key: 'allowPersonalMemory', label: '允许读取个人长期记忆（默认严格隔离）', options: yesNo, value: 'off', advanced: true },
    { key: 'allowDelegate', label: '允许向指定工作 Bot 委派任务', options: yesNo, value: 'off', advanced: true },
    {
      key: 'budgetPreset',
      label: '任务预算预设',
      options: [
        { id: 'standard', name: '标准工作（40步 / 15分钟）' },
        { id: 'quick', name: '快速轻量（30步 / 5分钟）' },
        { id: 'complex', name: '复杂长任务（120步 / 30分钟）' }
      ],
      value: 'standard',
      advanced: true
    },
    { key: 'maxSteps', label: '单轮显式步数硬限（留空用预设，1-200）', type: 'number', min: 1, max: 200, value: '', advanced: true },
    { key: 'maxDurationMs', label: '单轮显式时长硬限（毫秒，留空用预设，5000-3600000）', type: 'number', min: 5000, max: 3600000, value: '', advanced: true }
  ], '创建小毛球', async values => {
    const projectIds = checkedValues(projectChecks);
    const personalScope = values.personalScope === 'on';
    if (!projectIds.length && !personalScope) {
      throw Error('请至少勾选一个项目或开启个人范围。');
    }
    const allowedTools = checkedValues(toolChecks);
    const allowedPlugins = pluginChecks ? checkedValues(pluginChecks) : [];
    const readRoots = readRootChecks ? checkedValues(readRootChecks) : [];
    const writeRoots = writeRootChecks ? checkedValues(writeRootChecks) : [];
    const maxStepsVal = values.maxSteps !== '' && values.maxSteps != null ? Number(values.maxSteps) : undefined;
    const maxDurationVal = values.maxDurationMs !== '' && values.maxDurationMs != null ? Number(values.maxDurationMs) : undefined;
    const created = await api('/subbots', {
      displayName: values.displayName,
      rolePrompt: values.rolePrompt,
      lifecyclePolicy: values.lifecyclePolicy,
      modelMode: values.modelMode,
      modelId: values.modelMode === 'explicit' ? values.modelId : null,
      projectIds,
      personalScope,
      permissions: {
        allowedTools,
        allowedPlugins,
        readRoots,
        writeRoots,
        allowHomeRead: values.allowHomeRead === 'on',
        allowHomeWrite: values.allowHomeWrite === 'on',
        allowExternalShare: values.allowExternalShare === 'on',
        allowPersonalMemory: values.allowPersonalMemory === 'on',
        allowDelegate: values.allowDelegate === 'on',
        allowedDelegateIds: values.allowDelegate === 'on' ? state.instances.filter(i => i.id !== 'main').map(i => i.id) : [],
        budgetPreset: values.budgetPreset || 'standard',
        ...(maxStepsVal !== undefined ? { maxSteps: maxStepsVal, maxToolCalls: maxStepsVal } : {}),
        ...(maxDurationVal !== undefined ? { maxDurationMs: maxDurationVal } : {})
      }
    });
    await actions.load({ full: false, instances: true });
    actions.renderChrome();
    notice(`已创建小毛球「${created.displayName}」`);
    if (opts.openAfter !== false) actions.selectBot(created.id);
  }, {
    wide: true,
    back: opts.back,
    description: '小毛球是运行在工作台宿主内的全功能子 Bot：支持多步工具调用、专属隔离记忆、遵循项目共享规范，可与毛球或其他 Bot 并发运行。'
  });

  const selectedProjects = new Set(opts.projectId ? [opts.projectId] : []);
  const projectChecks = checkboxGroup('授权参与的项目', state.projects.map(p => [p.id, p.name]), selectedProjects);
  if (state.projects.length) ui.controls.personalScope.closest('label')?.after(projectChecks);

  const availablePlugins = allowedPluginOptions(pluginsRes);
  const toolChecks = checkboxGroup('允许使用的工具（最小权限）', [...subbotAssignableTools, ...availablePlugins.tools], defaultToolSet);
  const pluginChecks = availablePlugins.plugins.length
    ? checkboxGroup('允许使用的插件', availablePlugins.plugins, new Set())
    : null;
  const readRootChecks = (policy.readRoots || []).length
    ? checkboxGroup('允许读取的本机目录（所有者已授权目录的子集）', policy.readRoots.map(r => [r, r]), new Set())
    : null;
  const writeRootChecks = (policy.writeRoots || []).length
    ? checkboxGroup('允许写入的本机目录（所有者已授权目录的子集）', policy.writeRoots.map(r => [r, r]), new Set())
    : null;
  const advBody = ui.advancedFold?.querySelector('.form-advanced-body');
  if (advBody) {
    advBody.append(toolChecks);
    if (pluginChecks) advBody.append(pluginChecks);
    if (readRootChecks) advBody.append(readRootChecks);
    if (writeRootChecks) advBody.append(writeRootChecks);
  }

  const syncModelVisibility = () => {
    const row = ui.controls.modelId.closest('label');
    if (row) row.hidden = ui.controls.modelMode.value !== 'explicit';
  };
  ui.controls.modelMode.addEventListener('change', syncModelVisibility);
  syncModelVisibility();
}

export async function openSubbotSettingsDialog(subbotId, actions, back = null) {
  const [sub, modelsRes, pluginsRes, policy] = await Promise.all([
    api('/subbots/' + url(subbotId)),
    api('/chat/models'),
    api('/chat/plugins').catch(() => ({ plugins: [] })),
    api('/chat/policy').catch(() => ({ readRoots: [], writeRoots: [] }))
  ]);

  const modelOptions = (modelsRes.models || []).map(m => ({ id: m.id, name: modelLabel(m) }));
  const activeModelName = (modelsRes.models || []).find(m => m.id === modelsRes.activeId)?.name || modelsRes.activeId;
  const resolved = sub.resolvedModel || {};
  const statusTone = sub.lifecycleState === 'active' ? 'online' : sub.lifecycleState === 'paused' ? 'question' : '';

  const statusCard = el('div', 'record',
    el('div', 'record-head',
      el('strong', '', `${sub.displayName}（${sub.id}）`),
      el('span', 'badge ' + statusTone, phase(sub.lifecycleState))
    ),
    el('small', 'muted', [
      `策略：${lifecycleLabels[sub.lifecyclePolicy] || sub.lifecyclePolicy}`,
      `模型：${sub.modelMode === 'inherit' ? '跟随主模型' : '指定模型'} · ${resolved.modelName || '未解析'}`,
      `版本 v${sub.revision}`
    ].join(' · ')),
    resolved.available === false
      ? el('p', 'form-err', `模型当前不可用：${resolved.reason || '所选模型已被停用或删除，请先切换模型或恢复配置。'}`)
      : null,
    el('div', 'actions',
      btn('工作记忆', () => openSubbotMemoriesDialog(sub.id, actions, () => openSubbotSettingsDialog(sub.id, actions, back)), 'secondary btn-xs', 'file'),
      btn('岗位档案', () => openRoleDetails(sub, actions, () => openSubbotSettingsDialog(sub.id, actions, back)), 'secondary btn-xs', 'task'),
      sub.lifecycleState === 'active'
        ? btn('暂停', async () => {
          await api('/subbots/' + url(sub.id) + '/lifecycle', { action: 'pause', expectedRevision: sub.revision });
          await actions.load({ full: false, instances: true });
          actions.renderChrome();
          await actions.refresh();
          notice(`已暂停「${sub.displayName}」，其绑定的自动计划与持续目标已同步暂停。`);
          await openSubbotSettingsDialog(sub.id, actions, back);
        }, 'secondary btn-xs')
        : null,
      sub.lifecycleState === 'paused'
        ? btn('恢复启用', async () => {
          await api('/subbots/' + url(sub.id) + '/lifecycle', { action: 'resume', expectedRevision: sub.revision });
          await actions.load({ full: false, instances: true });
          actions.renderChrome();
          await actions.refresh();
          notice(`已恢复「${sub.displayName}」`);
          await openSubbotSettingsDialog(sub.id, actions, back);
        }, 'primary btn-xs')
        : null,
      ['active', 'paused'].includes(sub.lifecycleState)
        ? btn('归档', async () => {
          const ok = await confirmDialog({
            title: '归档小毛球',
            body: `归档「${sub.displayName}」后将停止运行并暂停关联计划/目标，历史会话、记忆与交付物均会保留，可随时恢复。`,
            confirmLabel: '确认归档'
          });
          if (!ok) return;
          await api('/subbots/' + url(sub.id) + '/lifecycle', { action: 'archive', expectedRevision: sub.revision });
          await actions.load({ full: false, instances: true });
          actions.renderChrome();
          await actions.refresh();
          notice(`已归档「${sub.displayName}」`);
          await openSubbotSettingsDialog(sub.id, actions, back);
        }, 'secondary btn-xs', 'archive')
        : null,
      sub.lifecycleState === 'archived'
        ? btn('取消归档（恢复）', async () => {
          await api('/subbots/' + url(sub.id) + '/lifecycle', { action: 'restore', expectedRevision: sub.revision });
          await actions.load({ full: false, instances: true });
          actions.renderChrome();
          await actions.refresh();
          notice(`已恢复「${sub.displayName}」`);
          await openSubbotSettingsDialog(sub.id, actions, back);
        }, 'primary btn-xs', 'refresh')
        : null,
      sub.lifecycleState === 'archived'
        ? btn('删除小毛球', async () => {
          const impact = await api('/subbots/' + url(sub.id) + '/impact');
          const detail = el('div', 'kv-list',
            el('div', 'kv-row', el('span', 'kv-key', '关联会话'), el('span', 'kv-val', `${impact.threadCount ?? 0} 个（保留只读历史）`)),
            el('div', 'kv-row', el('span', 'kv-key', '活动任务'), el('span', 'kv-val', `${impact.activeTasks?.length ?? 0} 个`)),
            el('div', 'kv-row', el('span', 'kv-key', '专属工作记忆'), el('span', 'kv-val', `${impact.memoryCount ?? 0} 条（保留不删）`)),
            el('div', 'kv-row', el('span', 'kv-key', '产出交付物'), el('span', 'kv-val', `${impact.deliverableCount ?? 0} 份（保留不删）`)),
            el('div', 'kv-row', el('span', 'kv-key', '关联计划 / 目标'), el('span', 'kv-val', `${impact.schedules?.length ?? 0} / ${impact.goals?.length ?? 0}`))
          );
          const ok = await confirmDialog({
            title: '删除已归档的小毛球',
            body: `删除「${sub.displayName}」将从活动列表移除（保留审计墓碑、历史消息与交付物）。`,
            details: detail,
            confirmLabel: '确认删除',
            destructive: true
          });
          if (!ok) return;
          await api('/subbots/' + url(sub.id) + '/lifecycle', { action: 'delete', confirm: true, expectedRevision: sub.revision });
          await actions.load({ full: false, instances: true });
          actions.renderChrome();
          await actions.refresh();
          $('dialog').close();
          notice(`已删除小毛球「${sub.displayName}」，历史与交付物已安全保留。`);
        }, 'destructive-ghost btn-xs', 'trash')
        : null,
      ['archived', 'deleted'].includes(sub.lifecycleState)
        ? btn('清理归档数据', async () => {
          const ok = await confirmDialog({
            title: '永久清理归档会话与工作记忆',
            body: `仅清理「${sub.displayName}」的专属工作记忆与非交付会话内容；项目共享规范、已产出交付物与任务审计回执仍将保留。此操作不可撤销！`,
            confirmLabel: '确认清理数据',
            destructive: true
          });
          if (!ok) return;
          const res = await api('/subbots/' + url(sub.id) + '/lifecycle', { action: 'purge_data', confirm: true, purgeMemories: true, purgeThreads: true, expectedRevision: sub.revision });
          notice(`已清理 ${res.purgedMemories ?? 0} 条记忆、${res.purgedThreads ?? 0} 个会话（保留 ${res.deliverablesPreserved ?? 0} 份交付物）。`);
          await openSubbotSettingsDialog(sub.id, actions, back);
        }, 'destructive-ghost btn-xs')
        : null
    )
  );

  if (sub.lifecycleState === 'deleted') {
    displayDialog(`小毛球详情 · ${sub.displayName}`, [statusCard], [btn('关闭', () => $('dialog').close(), 'ghost')], { back, wide: true });
    return;
  }

  const perms = sub.permissions || {};
  const ui = form(`小毛球设置 · ${sub.displayName}`, [
    { key: 'displayName', label: '名称', value: sub.displayName, required: true },
    { key: 'rolePrompt', label: '职责与角色设定', type: 'textarea', value: sub.rolePrompt, required: true },
    {
      key: 'lifecyclePolicy',
      label: '生命周期策略',
      options: Object.entries(lifecycleLabels).map(([id, name]) => ({ id, name })),
      value: sub.lifecyclePolicy || 'persistent'
    },
    {
      key: 'modelMode',
      label: '模型来源',
      options: [
        { id: 'inherit', name: `跟随毛球当前主模型（当前：${activeModelName}）` },
        { id: 'explicit', name: '独立指定模型' }
      ],
      value: sub.modelMode || 'inherit'
    },
    {
      key: 'modelId',
      label: '指定模型',
      options: modelOptions.length ? modelOptions : [{ id: 'codex', name: '本机 Codex' }],
      value: sub.modelId || modelsRes.activeId || 'codex'
    },
    { key: 'personalScope', label: '允许在个人范围运行', options: yesNo, value: sub.personalScope ? 'on' : 'off' },
    { key: 'allowHomeRead', label: '允许读取项目资料（毛球之家）', options: yesNo, value: perms.allowHomeRead !== false ? 'on' : 'off', advanced: true },
    { key: 'allowHomeWrite', label: '允许写入普通笔记/交接/待办', options: yesNo, value: perms.allowHomeWrite ? 'on' : 'off', advanced: true },
    { key: 'allowExternalShare', label: '允许按授权使用外部模型和网络工具', options: yesNo, value: perms.allowExternalShare !== false ? 'on' : 'off', advanced: true },
    { key: 'allowPersonalMemory', label: '允许读取个人长期记忆', options: yesNo, value: perms.allowPersonalMemory ? 'on' : 'off', advanced: true },
    { key: 'allowDelegate', label: '允许向其他 Bot 委派任务', options: yesNo, value: perms.allowDelegate ? 'on' : 'off', advanced: true },
    {
      key: 'budgetPreset',
      label: '任务预算预设',
      options: [
        { id: '', name: '保持当前数值' },
        { id: 'standard', name: '标准工作（40步 / 15分钟）' },
        { id: 'quick', name: '快速轻量（30步 / 5分钟）' },
        { id: 'complex', name: '复杂长任务（120步 / 30分钟）' }
      ],
      value: '',
      advanced: true
    },
    { key: 'maxSteps', label: '单轮步数上限（1-200）', type: 'number', min: 1, max: 200, value: perms.maxSteps ?? 40, advanced: true },
    { key: 'maxDurationMs', label: '单轮时长上限（毫秒，5000-3600000）', type: 'number', min: 5000, max: 3600000, value: perms.maxDurationMs ?? 900000, advanced: true }
  ], '保存修改', async values => {
    const projectIds = checkedValues(projectChecks);
    const personalScope = values.personalScope === 'on';
    if (!projectIds.length && !personalScope) throw Error('请至少保留一个授权项目或开启个人范围。');
    const stepChanged = Number(values.maxSteps) !== perms.maxSteps;
    const durChanged = Number(values.maxDurationMs) !== perms.maxDurationMs;
    await api('/subbots/' + url(sub.id), {
      expectedRevision: sub.revision,
      displayName: values.displayName,
      rolePrompt: values.rolePrompt,
      lifecyclePolicy: values.lifecyclePolicy,
      modelMode: values.modelMode,
      modelId: values.modelMode === 'explicit' ? values.modelId : null,
      projectIds,
      personalScope,
      permissions: {
        ...perms,
        allowedTools: [...checkedValues(toolChecks), ...(perms.allowedTools || []).filter(name => !visibleToolNames.has(name))],
        allowedPlugins: pluginChecks ? checkedValues(pluginChecks) : (perms.allowedPlugins || []),
        readRoots: readRootChecks ? checkedValues(readRootChecks) : (perms.readRoots || []),
        writeRoots: writeRootChecks ? checkedValues(writeRootChecks) : (perms.writeRoots || []),
        allowHomeRead: values.allowHomeRead === 'on',
        allowHomeWrite: values.allowHomeWrite === 'on',
        allowExternalShare: values.allowExternalShare === 'on',
        allowPersonalMemory: values.allowPersonalMemory === 'on',
        allowDelegate: values.allowDelegate === 'on',
        allowedDelegateIds: values.allowDelegate === 'on'
          ? (perms.allowedDelegateIds?.length ? perms.allowedDelegateIds : state.instances.filter(i => i.id !== 'main' && i.id !== sub.id).map(i => i.id))
          : [],
        ...(values.budgetPreset ? { budgetPreset: values.budgetPreset } : {}),
        ...(stepChanged && !values.budgetPreset ? { maxSteps: Number(values.maxSteps), maxToolCalls: Number(values.maxSteps) } : {}),
        ...(durChanged && !values.budgetPreset ? { maxDurationMs: Number(values.maxDurationMs) } : {})
      }
    }, 'PATCH');
    await actions.load({ full: false, instances: true });
    actions.renderChrome();
    await actions.refresh();
    notice(`已更新「${values.displayName}」配置（修改立即生效，在途旧授权将自动拦截）。`);
  }, { back, wide: true });

  ui.body.prepend(statusCard);
  const projectChecks = checkboxGroup('授权参与的项目', state.projects.map(p => [p.id, p.name]), new Set(sub.projectIds || []));
  if (state.projects.length) ui.controls.personalScope.closest('label')?.after(projectChecks);

  const availablePlugins = allowedPluginOptions(pluginsRes, perms.allowedPlugins || []);
  const tools = [...subbotAssignableTools, ...availablePlugins.tools];
  const visibleToolNames = new Set(tools.map(([name]) => name));
  const toolChecks = checkboxGroup('允许使用的工具', tools, new Set(perms.allowedTools || []));
  const pluginChecks = availablePlugins.plugins.length
    ? checkboxGroup('允许使用的插件', availablePlugins.plugins, new Set(perms.allowedPlugins || []))
    : null;
  const readRootChecks = (policy.readRoots || []).length
    ? checkboxGroup('允许读取的本机目录', policy.readRoots.map(r => [r, r]), new Set(perms.readRoots || []))
    : null;
  const writeRootChecks = (policy.writeRoots || []).length
    ? checkboxGroup('允许写入的本机目录', policy.writeRoots.map(r => [r, r]), new Set(perms.writeRoots || []))
    : null;
  const advBody = ui.advancedFold?.querySelector('.form-advanced-body');
  if (advBody) {
    advBody.append(toolChecks);
    if (pluginChecks) advBody.append(pluginChecks);
    if (readRootChecks) advBody.append(readRootChecks);
    if (writeRootChecks) advBody.append(writeRootChecks);
  }
  const syncModelVisibility = () => {
    const row = ui.controls.modelId.closest('label');
    if (row) row.hidden = ui.controls.modelMode.value !== 'explicit';
  };
  ui.controls.modelMode.addEventListener('change', syncModelVisibility);
  syncModelVisibility();
}

export async function openSubbotMemoriesDialog(subbotId, actions, back = null) {
  const [sub, memRes] = await Promise.all([
    api('/subbots/' + url(subbotId)),
    api('/subbots/' + url(subbotId) + '/memories')
  ]);
  const list = items(memRes);
  const scopeName = m => m.projectId ? (state.projects.find(p => p.id === m.projectId)?.name || m.projectId) : '个人工作记忆';

  const openAdd = () => {
    const scopeOpts = [
      ...(sub.personalScope ? [{ id: '', name: '个人工作记忆' }] : []),
      ...(sub.projectIds || []).map(pid => ({ id: pid, name: '项目 · ' + (state.projects.find(p => p.id === pid)?.name || pid) }))
    ];
    form(`新增工作记忆 · ${sub.displayName}`, [
      { key: 'projectId', label: '所属范围', options: scopeOpts.length ? scopeOpts : [{ id: '', name: '个人工作记忆' }] },
      { key: 'kind', label: '分类', options: Object.entries(memoryKindLabels).map(([id, name]) => ({ id, name })), value: 'experience' },
      { key: 'factKey', label: '事实键（可选，同类自动修订）', placeholder: '例如 report_format' },
      { key: 'body', label: '记忆内容', type: 'textarea', required: true }
    ], '保存', async values => {
      await api('/subbots/' + url(sub.id) + '/memories', {
        projectId: values.projectId || null,
        kind: values.kind,
        factKey: values.factKey || undefined,
        body: values.body
      });
      await openSubbotMemoriesDialog(sub.id, actions, back);
    }, { back: () => openSubbotMemoriesDialog(sub.id, actions, back) });
  };

  displayDialog(`专属隔离工作记忆 · ${sub.displayName}`, [
    el('p', 'muted', '该记忆仅归属此小毛球并按项目/个人范围严格隔离，不会泄漏给其他小毛球或混入你的个人长期记忆。'),
    ...(list.length ? list.map(m => el('article', 'record',
      el('div', 'record-head',
        el('strong', '', `${memoryKindLabels[m.kind] || m.kind}${m.factKey ? ' · ' + m.factKey : ''}`),
        el('span', 'badge', `${scopeName(m)} · v${m.revision}`)
      ),
      el('p', 'text', m.body),
      el('div', 'actions',
        btn('编辑', () => form('编辑工作记忆', [
          { key: 'body', label: '内容', type: 'textarea', value: m.body, required: true }
        ], '保存', async ({ body }) => {
          await api('/subbots/' + url(sub.id) + '/memories/' + url(m.id), {
            body, expectedRevision: m.revision, projectId: m.projectId
          }, 'PATCH');
          await openSubbotMemoriesDialog(sub.id, actions, back);
        }, { back: () => openSubbotMemoriesDialog(sub.id, actions, back) }), 'secondary btn-xs'),
        btn('遗忘', async () => {
          await api('/subbots/' + url(sub.id) + '/memories/' + url(m.id), {
            expectedRevision: m.revision, projectId: m.projectId
          }, 'DELETE');
          await openSubbotMemoriesDialog(sub.id, actions, back);
        }, 'destructive-ghost btn-xs')
      )
    )) : [el('p', 'muted', '暂无专属工作记忆。')])
  ], [
    btn('新增记忆', openAdd, 'primary', 'plus'),
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { back, wide: true });
}

export async function openSubbotManagementPolicyDialog(back = null) {
  const [policy, modelsRes] = await Promise.all([
    api('/chat/policy'),
    api('/chat/models')
  ]);
  const mgmt = policy.subbotManagement || {};
  const ui = form('毛球的小毛球管理授权', [
    { key: 'enabled', label: '总开关：允许毛球按以下边界自主管理小毛球', options: yesNo, value: mgmt.enabled ? 'on' : 'off' },
    { key: 'allowCreate', label: '允许毛球按需创建新小毛球', options: yesNo, value: mgmt.allowCreate ? 'on' : 'off' },
    { key: 'allowFactCoordination', label: '允许毛球根据项目中已确认的事实答复小毛球并继续任务', options: yesNo, value: mgmt.allowFactCoordination ? 'on' : 'off' },
    { key: 'allowUpdateRole', label: '允许毛球调整小毛球名称与职责说明', options: yesNo, value: mgmt.allowUpdateRole ? 'on' : 'off' },
    { key: 'allowSelectModel', label: '允许毛球为小毛球选择/切换模型', options: yesNo, value: mgmt.allowSelectModel ? 'on' : 'off' },
    { key: 'allowAssignTools', label: '允许毛球为小毛球分配工具权限', options: yesNo, value: mgmt.allowAssignTools ? 'on' : 'off' },
    { key: 'allowManageTeams', label: '允许毛球创建和管理项目协作小组', options: yesNo, value: mgmt.allowManageTeams ? 'on' : 'off' },
    { key: 'allowPauseArchive', label: '允许毛球暂停、恢复和归档小毛球', options: yesNo, value: mgmt.allowPauseArchive ? 'on' : 'off' },
    { key: 'allowDeleteArchived', label: '允许毛球删除已归档的小毛球（保留历史与交付物）', options: yesNo, value: mgmt.allowDeleteArchived ? 'on' : 'off', advanced: true },
    { key: 'maxSubbots', label: '活跃小毛球数量上限（1 - 50）', type: 'number', min: 1, max: 50, value: mgmt.maxSubbots ?? 12 },
    { key: 'maxConcurrentSubbots', label: '同时并发运行小毛球上限（1 - 10）', type: 'number', min: 1, max: 10, value: mgmt.maxConcurrentSubbots ?? 4 }
  ], '保存授权', async values => {
    const allowedModelIds = checkedValues(modelChecks);
    const allowedProjectIds = checkedValues(projectChecks);
    await api('/chat/policy', {
      subbotManagement: {
        enabled: values.enabled === 'on',
        allowCreate: values.allowCreate === 'on',
        allowFactCoordination: values.allowFactCoordination === 'on',
        allowUpdateRole: values.allowUpdateRole === 'on',
        allowSelectModel: values.allowSelectModel === 'on',
        allowAssignTools: values.allowAssignTools === 'on',
        allowManageTeams: values.allowManageTeams === 'on',
        allowPauseArchive: values.allowPauseArchive === 'on',
        allowDeleteArchived: values.allowDeleteArchived === 'on',
        maxSubbots: Number(values.maxSubbots),
        maxConcurrentSubbots: Number(values.maxConcurrentSubbots),
        allowedModelIds: allowedModelIds.length ? allowedModelIds : null,
        allowedProjectIds: allowedProjectIds.length ? allowedProjectIds : null
      }
    });
    notice('毛球的小毛球管理授权已保存并立即生效。');
  }, {
    back,
    wide: true,
    description: '默认全部关闭（需要逐次确认）。开启后毛球可在设定边界内直接组建和调度小毛球；永久清理归档历史不可预授权，关闭总开关即可随时撤销。'
  });

  const modelChecks = checkboxGroup(
    '限制毛球可分配的模型白名单（全不选表示不限已启用模型）',
    (modelsRes.models || []).map(m => [m.id, modelLabel(m)]),
    new Set(mgmt.allowedModelIds || [])
  );
  const projectChecks = checkboxGroup(
    '限制毛球可授权的项目白名单（全不选表示不限）',
    state.projects.map(p => [p.id, p.name]),
    new Set(mgmt.allowedProjectIds || [])
  );
  const advBody = ui.advancedFold?.querySelector('.form-advanced-body');
  if (advBody) {
    advBody.append(modelChecks);
    if (state.projects.length) advBody.append(projectChecks);
  }
  const presetBar = el('div', 'actions',
    btn('一键应用：项目内自主协作', async () => {
      await api('/chat/policy', {
        authorizationPreset: 'project_autonomous',
        subbotManagement: { allowedProjectIds: checkedValues(projectChecks).length ? checkedValues(projectChecks) : null }
      });
      notice('已应用项目内自主协作预设（高风险、跨项目和永久删除仍需确认）。');
      await openSubbotManagementPolicyDialog(back);
    }, 'secondary btn-sm'),
    btn('一键撤销：恢复保守模式', async () => {
      await api('/chat/policy', { authorizationPreset: 'conservative' });
      notice('已撤销自主协作预授权并恢复保守模式。');
      await openSubbotManagementPolicyDialog(back);
    }, 'ghost btn-sm')
  );
  ui.body.prepend(presetBar);
}

export async function openProjectSpecsDialog(projectId, actions, back = null) {
  const project = state.projects.find(p => p.id === projectId);
  const res = await api('/projects/' + url(projectId) + '/specs?includeArchived=1');
  const specs = items(res);

  const openEditor = (existing = null) => form(existing ? `编辑项目规范 · ${existing.title}` : '新增项目共享规范', [
    { key: 'category', label: '类别', options: Object.entries(specCategoryLabels).map(([id, name]) => ({ id, name })), value: existing?.category || 'requirement' },
    { key: 'title', label: '标题', value: existing?.title || '', required: true, placeholder: '例如 API 兼容性约定 / 交付文档规范' },
    { key: 'body', label: '规范正文（所有参与此项目的毛球、小毛球与外接 Agent 强制遵循）', type: 'textarea', value: existing?.body || '', required: true },
    ...(existing ? [{ key: 'changeNote', label: '修订说明（可选）', placeholder: '简述本次变更原因' }] : [])
  ], existing ? '保存新版本' : '创建规范', async values => {
    if (existing) {
      await api('/specs/' + url(existing.id), {
        expectedVersion: existing.version,
        category: values.category,
        title: values.title,
        body: values.body,
        changeNote: values.changeNote || undefined
      }, 'PATCH');
      notice('项目规范已升级版本，已同步标记旧摘要/运行中任务核对最新规范。');
    } else {
      await api('/projects/' + url(projectId) + '/specs', values);
      notice('项目共享规范已创建。');
    }
    await actions.refresh();
    await openProjectSpecsDialog(projectId, actions, back);
  }, { back: () => openProjectSpecsDialog(projectId, actions, back), wide: true });

  const openHistory = async spec => {
    const detail = await api('/specs/' + url(spec.id) + '?revisions=1');
    const revs = detail.revisions || [];
    displayDialog(`规范修订历史 · ${spec.title}`, revs.length
      ? revs.map(r => el('article', 'record',
        el('div', 'record-head', el('strong', '', `v${r.version} · ${r.author}`), el('small', 'muted', at(r.createdAt))),
        r.changeNote ? el('small', 'muted', '修订说明：' + r.changeNote) : null,
        renderMarkdown(r.body || '')
      ))
      : [el('p', 'muted', '暂无历史修订记录。')],
    [btn('返回', () => openProjectSpecsDialog(projectId, actions, back), 'ghost')], { wide: true });
  };

  displayDialog(`项目共享规范 · ${project?.name || ''}`, [
    el('p', 'muted', '权威共享规范会自动、确定性地注入毛球、所有参与此项目的小毛球及外接 Agent 任务简报，保证全队对需求与约束理解一致。'),
    ...(specs.length ? specs.map(s => el('article', 'record spec-card',
      el('div', 'record-head',
        el('strong', '', s.title),
        el('div', 'actions',
          el('span', 'badge brand', specCategoryLabels[s.category] || s.category),
          el('span', 'badge ' + (s.status === 'active' ? 'online' : ''), `v${s.version} · ${s.status === 'active' ? '生效中' : phase(s.status)}`)
        )
      ),
      renderMarkdown(s.body || ''),
      el('small', 'muted', `${s.author} · 更新于 ${at(s.updatedAt)}`),
      el('div', 'actions',
        btn('编辑新版本', () => openEditor(s), 'secondary btn-xs', 'edit'),
        btn('修订历史', () => openHistory(s), 'ghost btn-xs', 'clock'),
        s.status === 'active' ? btn('归档', async () => {
          await api('/specs/' + url(s.id), { expectedVersion: s.version, status: 'archived' }, 'PATCH');
          await openProjectSpecsDialog(projectId, actions, back);
        }, 'ghost btn-xs', 'archive') : null
      )
    )) : [el('p', 'muted', '该项目尚未建立权威共享规范。')])
  ], [
    btn('新增共享规范', () => openEditor(), 'primary', 'plus'),
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { back, wide: true });
}

export async function openProjectTeamsDialog(projectId, actions, back = null) {
  const project = state.projects.find(p => p.id === projectId);
  const [teamsRes, superv, msgsRes] = await Promise.all([
    api('/teams?projectId=' + url(projectId) + '&includeArchived=1'),
    api('/supervision?projectId=' + url(projectId)),
    api('/bot-messages?projectId=' + url(projectId) + '&limit=25')
  ]);
  const teams = items(teamsRes);
  const messages = items(msgsRes);
  const deliveryNotice = {
    queued: '协作消息已记录，等待接收 Bot 处理。',
    recorded: '协作消息已记录。',
    unavailable: '消息已记录，接收 Bot 当前没有可用的协作会话。',
    rate_limited: '消息已记录，达到协作唤醒频率上限。',
    duplicate: '已有相同协作消息。'
  };
  const deliveryLabel = m => {
    if (['received', 'done'].includes(m.nativeDeliveryStatus)) return '节点已回执';
    if (['sent', 'queued', 'waiting'].includes(m.nativeDeliveryStatus)) return '等待节点回执';
    if (['failed', 'uncertain', 'held', 'withdrawn'].includes(m.nativeDeliveryStatus)) return '送达待核对';
    if (m.status === 'rejected' || m.deliveryJobStatus === 'failed') return '未送达';
    if (m.recipientJobStatus === 'done') return '已处理';
    if (['failed', 'cancelled'].includes(m.recipientJobStatus)) return '处理未完成';
    if (m.recipientJobStatus || m.deliveryJobStatus === 'queued') return '等待处理';
    return '已记录';
  };

  const openCreateTeam = () => {
    const eligibleBots = state.instances.filter(i => i.id !== 'main');
    const ui = form(`新建协作小组 · ${project?.name || ''}`, [
      { key: 'name', label: '小组名称', required: true, placeholder: '例如 交付攻坚组 / 调研与文案组' },
      { key: 'description', label: '小组目标与协作职责', type: 'textarea', placeholder: '说明各成员分工与协作约定' }
    ], '创建小组', async values => {
      const members = checkedValues(memberChecks).map(botId => ({ botId, role: 'member', canDirectCommunicate: true }));
      await api('/teams', {
        projectId,
        name: values.name,
        description: values.description,
        members
      });
      notice(`已创建协作小组「${values.name}」`);
      await openProjectTeamsDialog(projectId, actions, back);
    }, { back: () => openProjectTeamsDialog(projectId, actions, back), wide: true });
    const memberChecks = checkboxGroup(
      '初始成员（勾选已授权此项目的小毛球或 Agent）',
      eligibleBots.map(b => [b.id, `${b.name} (${b.botCategory === 'subbot' ? '小毛球' : b.adapterKey || 'Bot'})`]),
      new Set()
    );
    if (eligibleBots.length) ui.body.append(memberChecks);
  };

  const openAddMember = team => {
    const currentIds = new Set((team.members || []).map(m => m.botId));
    const candidates = state.instances.filter(i => i.id !== 'main' && !currentIds.has(i.id));
    if (!candidates.length) return notice('没有可新增的成员 Bot。');
    form(`添加成员 · ${team.name}`, [
      { key: 'botId', label: '选择 Bot', options: candidates.map(b => ({ id: b.id, name: `${b.name} (${b.botCategory === 'subbot' ? '小毛球' : b.adapterKey || 'Bot'})` })), required: true },
      { key: 'role', label: '小组角色', value: 'member', placeholder: '例如 researcher / writer / reviewer' },
      { key: 'responsibilities', label: '职责说明', placeholder: '负责的具体任务' },
      { key: 'canDirectCommunicate', label: '允许组内直接通信', options: yesNo, value: 'on' }
    ], '添加', async values => {
      await api('/teams/' + url(team.id) + '/members', {
        botId: values.botId,
        role: values.role,
        responsibilities: values.responsibilities,
        canDirectCommunicate: values.canDirectCommunicate === 'on'
      });
      await openProjectTeamsDialog(projectId, actions, back);
    }, { back: () => openProjectTeamsDialog(projectId, actions, back) });
  };

  const openSendMsg = () => {
    const recipients = state.instances.filter(i => i.id !== 'main');
    if (!recipients.length) return notice('暂无可通知的 Bot。');
    form('发送结构化协作消息', [
      { key: 'recipientBotId', label: '接收 Bot', options: recipients.map(b => ({ id: b.id, name: b.name })), required: true },
      { key: 'teamId', label: '关联小组（可选）', options: [{ id: '', name: '不限定小组' }, ...teams.map(t => ({ id: t.id, name: t.name }))] },
      { key: 'kind', label: '消息类型', options: [['assign', '任务派发'], ['question', '追问澄清'], ['review', '验收意见'], ['supervision', '监督提醒']].map(([id, name]) => ({ id, name })), value: 'supervision' },
      { key: 'body', label: '消息内容', type: 'textarea', required: true }
    ], '发送', async values => {
      const receipt = await api('/bot-messages', {
        projectId,
        teamId: values.teamId || undefined,
        recipientBotId: values.recipientBotId,
        kind: values.kind,
        body: values.body
      });
      notice(deliveryNotice[receipt.delivery] ?? deliveryNotice.recorded);
      await openProjectTeamsDialog(projectId, actions, back);
    }, { back: () => openProjectTeamsDialog(projectId, actions, back) });
  };

  const teamCards = teams.length
    ? teams.map(t => el('article', 'record',
      el('div', 'record-head',
        el('strong', '', t.name),
        el('span', 'badge ' + (t.status === 'active' ? 'online' : ''), phase(t.status))
      ),
      t.description ? el('p', 'muted', t.description) : null,
      el('div', 'team-members-list', ...(t.members || []).map(m => el('div', 'kv-row',
        el('span', 'kv-key', `${m.botName} (${m.role})`),
        el('div', 'actions',
          el('span', 'badge', m.botCategory === 'subbot' ? '小毛球' : m.botCategory === 'main' ? '主 Bot' : 'Agent'),
          m.botId !== 'main' ? btn('移除', async () => {
            await api('/teams/' + url(t.id) + '/members/' + url(m.botId), {}, 'DELETE');
            await openProjectTeamsDialog(projectId, actions, back);
          }, 'ghost btn-xs') : null
        )
      ))),
      el('div', 'actions',
        t.status === 'active' ? btn('添加成员', () => openAddMember(t), 'secondary btn-xs', 'plus') : null,
        t.status === 'active' ? btn('归档小组', async () => {
          await api('/teams/' + url(t.id), { expectedRevision: t.revision, status: 'archived' }, 'PATCH');
          await openProjectTeamsDialog(projectId, actions, back);
        }, 'ghost btn-xs', 'archive') : null
      )
    ))
    : [el('p', 'muted', '暂无协作小组。创建小组后，同组小毛球和 Agent 可按规则直接协作并由毛球监督。')];

  const attention = (superv.tasks || []).filter(t => ['waiting_dependency', 'blocked', 'failed'].includes(t.status) || t.supervisionState);
  const supervCard = el('div', 'record',
    el('div', 'record-head',
      el('strong', '', '毛球监督总览'),
      el('span', 'badge brand', `任务 ${(superv.tasks || []).length} · 需关注 ${attention.length}`)
    ),
    ...(attention.length ? attention.slice(0, 8).map(t => {
      const supLabel = t.supervisionState && typeof t.supervisionState === 'object'
        ? (t.supervisionState.specOutdated ? '规范已更新' : t.supervisionState.userOverride ? '用户直达优先' : null)
        : (t.supervisionState ? phase(t.supervisionState) : null);
      return el('div', 'kv-row',
        el('span', 'kv-key', (t.goal || '').slice(0, 48)),
        el('span', 'badge ' + (t.status === 'blocked' || t.status === 'failed' ? 'error' : 'question'),
          [phase(t.status), supLabel].filter(Boolean).join(' · '))
      );
    }) : [el('p', 'muted', '当前所有任务运转正常，无阻塞或过期规范项。')])
  );

  const msgCards = messages.length
    ? messages.slice(0, 12).map(m => el('article', 'record',
      el('div', 'record-head',
        el('strong', '', `${m.senderBotId} → ${m.recipientBotId}`),
        el('span', 'badge', `${msgKindLabels[m.kind] || m.kind} · ${deliveryLabel(m)}`)
      ),
      el('p', 'text', m.body),
      el('small', 'muted', at(m.createdAt))
    ))
    : [el('p', 'muted', '暂无结构化 Bot 协作消息记录。')];

  displayDialog(`协作小组与监督 · ${project?.name || ''}`, [
    supervCard,
    el('h3', 'section-subtitle', '协作小组'),
    ...teamCards,
    el('h3', 'section-subtitle', '最近 Bot 协作消息'),
    ...msgCards
  ], [
    btn('新建小组', openCreateTeam, 'primary', 'plus'),
    btn('发送协作消息', openSendMsg, 'secondary', 'send'),
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { back, wide: true });
}

export async function openProjectDeliverablesDialog(projectId, actions, back = null) {
  const project = state.projects.find(p => p.id === projectId);
  const res = await api('/deliverables?projectId=' + url(projectId));
  const list = items(res);

  const openCreate = () => {
    const ui = form(`新建可核验交付物 · ${project?.name || ''}`, [
      { key: 'title', label: '交付物标题', required: true, placeholder: '例如 阶段性调研报告 / 指标对比表' },
      {
        key: 'format',
        label: '文件格式',
        options: [
          { id: 'md', name: 'Markdown (.md)' },
          { id: 'docx', name: 'Word 文档 (.docx)' },
          { id: 'pdf', name: 'PDF 文档 (.pdf)' },
          { id: 'xlsx', name: 'Excel 表格 (.xlsx)' }
        ],
        value: 'md'
      },
      { key: 'filename', label: '自定义文件名（可选）', placeholder: '例如 report.docx' },
      { key: 'content', label: '内容（MD/DOCX/PDF 填 Markdown 或正文；XLSX 填 CSV 每行逗号分隔）', type: 'textarea', required: true }
    ], '生成并校验', async values => {
      await api('/deliverables', {
        projectId,
        title: values.title,
        format: values.format,
        filename: values.filename || undefined,
        content: values.content
      });
      notice('交付物已生成并通过结构/内容回读校验。');
      await actions.refresh();
      await openProjectDeliverablesDialog(projectId, actions, back);
    }, { back: () => openProjectDeliverablesDialog(projectId, actions, back), wide: true });
    ui.controls.content.rows = 8;
  };

  const previewDeliverable = async (d, version) => {
    const path = '/deliverables/' + url(d.id);
    const detail = await api(path + '?content=1' + (version ? '&version=' + url(version) : ''));
    const latestVersion = detail.versions[0]?.version ?? detail.version;
    const current = detail.version === latestVersion;
    const refreshPreview = async item => {
      await actions.refresh();
      await previewDeliverable(item);
    };
    const saveEdit = async changes => {
      const item = await api(path, { projectId, expectedVersion: latestVersion, ...changes }, 'PATCH');
      notice('已保存并核验新版本。');
      await refreshPreview(item);
    };
    const openEdit = () => {
      if (detail.source?.sheets) {
        form('修改数据单元格', [
          { key: 'sheet', label: '工作表', options: detail.source.sheets.map(sheet => ({ id: sheet.name, name: sheet.name })) },
          { key: 'row', label: '数据行（第一行数据为 1）', type: 'number', min: 1, value: 1, required: true },
          { key: 'column', label: '列（第一列为 1）', type: 'number', min: 1, value: 1, required: true },
          { key: 'cell', label: '新值', placeholder: '文本、数字、true / false 或 null' }
        ], '保存新版本', async values => {
          let value = values.cell;
          try {
            const parsed = JSON.parse(value);
            if (parsed === null || ['string', 'number', 'boolean'].includes(typeof parsed)) value = parsed;
          } catch {}
          await saveEdit({ patches: [{ sheet: values.sheet, row: Number(values.row), column: Number(values.column), value }] });
        }, { back: () => previewDeliverable(d) });
      } else {
        const editor = form('编辑正文', [
          { key: 'content', label: '源正文', type: 'textarea', value: detail.source.content, required: true }
        ], '保存新版本', values => saveEdit({ content: values.content }), { back: () => previewDeliverable(d), wide: true });
        editor.controls.content.rows = 12;
      }
    };
    const convertible = { md: ['docx', 'html', 'pptx'], docx: ['md', 'pdf'], xlsx: ['pdf'], pptx: ['pdf'] }[detail.format] || [];
    const openConvert = () => {
      form('转换交付物', [
        { key: 'format', label: '目标格式', options: convertible.map(id => ({ id, name: id.toUpperCase() })) }
      ], '转换并核验', async ({ format }) => {
        const result = await api('/deliverables/convert', { projectId, deliverableId: d.id, format });
        notice('已生成并核验转换文件。');
        await refreshPreview(result);
      }, { back: () => previewDeliverable(d) });
    };
    const restore = async () => {
      if (!await confirmDialog({ title: '恢复历史版本', body: `将 v${detail.version} 保存为新的当前版本。`, confirmLabel: '恢复' })) return;
      await saveEdit({ restoreVersion: detail.version });
    };
    const history = el('details', 'record',
      el('summary', '', '版本历史'),
      ...detail.versions.map(rev => el('div', 'record-head',
        el('span', '', `v${rev.version} · ${rev.title} · ${at(rev.createdAt)}`),
        rev.version === detail.version ? el('small', 'muted', '正在预览') :
          btn('查看', () => previewDeliverable(d, rev.version), 'ghost btn-xs')
      ))
    );
    displayDialog(`预览 · ${detail.title} (${detail.format.toUpperCase()} v${detail.version})`, [
      el('div', 'record',
        el('small', 'muted', `${detail.filename} · ${detail.bytes} 字节 · SHA-256 ${detail.verification?.sha256?.slice(0, 12) || ''}`)
      ),
      detail.format === 'md'
        ? renderMarkdown(detail.textPreview || '')
        : el('pre', 'text', detail.textPreview || '（无可提取正文）'),
      history
    ], [
      btn('下载文件', () => downloadDeliverable(d.id, detail.version), 'primary', 'file'),
      ...(current ? [
        ...(detail.source ? [btn('编辑', openEdit, 'secondary')] : []),
        ...(convertible.length ? [btn('转换', openConvert, 'secondary')] : [])
      ] : [btn('恢复此版本', restore, 'secondary')]),
      btn('返回列表', () => openProjectDeliverablesDialog(projectId, actions, back), 'ghost')
    ], { wide: true });
  };

  displayDialog(`项目交付物 · ${project?.name || ''}`, [
    ...(list.length ? list.map(d => el('article', 'record deliverable-row',
      el('div', 'record-head',
        el('strong', '', d.title),
        el('div', 'actions',
          el('span', 'badge brand', d.format.toUpperCase()),
          el('span', 'badge online', `v${d.version} · ${phase(d.status)}`)
        )
      ),
      el('small', 'muted', [
        d.filename,
        `作者：${d.botId === 'main' ? '毛球' : (state.instances.find(i => i.id === d.botId)?.name || d.botId)}`,
        d.verification?.bytes ? `${d.verification.bytes} 字节` : null,
        at(d.updatedAt)
      ].filter(Boolean).join(' · ')),
      el('div', 'actions',
        btn('预览', () => previewDeliverable(d), 'secondary btn-xs', 'file'),
        btn('下载', () => downloadDeliverable(d.id), 'secondary btn-xs', 'arrow'),
        btn('磁盘核验', async () => {
          const check = await api('/deliverables/' + url(d.id) + '/verify', {});
          notice(check.ok ? `校验通过（${check.liveVerification.bytes} 字节 · SHA-256 ${check.liveVerification.sha256.slice(0, 10)}）` : '校验失败', check.ok ? 'info' : 'error');
        }, 'ghost btn-xs', 'check')
      )
    )) : [el('p', 'muted', '暂无项目交付物。可手动生成或让毛球/小毛球产出 MD、DOCX、PDF、XLSX 文件。')])
  ], [
    btn('新建交付物', openCreate, 'primary', 'plus'),
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { back, wide: true });
}
