import { $, api, at, btn, confirmDialog, displayDialog, el, form, getSubbots, items, notice, phase, phaseTone, state, url } from './lib.js';
import { daily } from './main-settings.js';

const triggerLabels = {
  once: '单次定时',
  cron: '周期 Cron',
  interval: '固定间隔',
  condition: '只读条件',
  event: '宿主事件'
};

const actionLabels = {
  reminder: '程序提醒（不调模型）',
  deterministic: '确定性通知（不调模型）',
  agent_turn: '唤醒小毛球执行',
  goal_wake: '唤醒持续目标',
  dreaming: '后台记忆整理'
};

const goalModeLabels = {
  goal: '达成型目标 (Goal)',
  iteration: '持续迭代 (Iteration)',
  watch: '监控型目标 (Watch)'
};

const acceptanceStatus = {
  pending: '待核对', verified: '宿主核对', owner_confirmed: '人工确认', model_assessed: '模型评估'
};

function acceptanceRules(value = []) {
  return { key: 'acceptanceChecks', label: '自动验收规则（可选 JSON）', type: 'textarea',
    value: value.length ? JSON.stringify(value, null, 2) : '',
    placeholder: '[{"criterion":"交付报告已归档","kind":"file","path":"report.md"}]' };
}

function readAcceptanceRules(value) {
  if (!value?.trim()) return [];
  try { return JSON.parse(value); }
  catch { throw new Error('自动验收规则须为有效的 JSON 数组'); }
}

function acceptanceResultLabel(result) {
  if (!result || result.status === 'pending') return acceptanceStatus.pending;
  return `${acceptanceStatus[result.status]} · ${result.met ? '满足' : '未满足'}${result.observed != null ? ` · 实测 ${result.observed}` : ''}`;
}

const notifyLabels = {
  always: '每次都通知',
  on_complete: '完成或出错时通知',
  on_change: '有实质变化时通知',
  on_error: '仅失败/阻塞时通知',
  silent: '静默（仅管理中心显示）'
};

const badgeTone = status => phaseTone(status);

const metaPill = text => text ? el('span', 'meta-pill', text) : null;

function formatUsage(used) {
  if (!used || typeof used !== 'object') return '尚无消耗';
  const parts = [];
  if (used.iterations != null) parts.push(`${used.iterations} 轮`);
  if (used.runs != null) parts.push(`${used.runs} 次运行`);
  if (used.modelCalls != null) parts.push(`${used.modelCalls} 次模型调用`);
  if (used.totalTokens > 0) parts.push(`${used.totalTokens} tok`);
  if (used.unknownUsageCalls > 0) parts.push(`含 ${used.unknownUsageCalls} 次未上报用量`);
  return parts.join(' · ') || '尚无消耗';
}

function localTimeStr(iso) {
  if (!iso) return '未安排';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function toDatetimeLocal(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function withLocalTimezone(value) {
  const raw = String(value || '').trim();
  if (!raw) return undefined;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const pad = n => String(n).padStart(2, '0');
  return `${raw.length === 16 ? raw + ':00' : raw}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function automationView(actions) {
  let latestData = null;

  function projectName(pid) {
    if (!pid) return '个人范围';
    return state.projects.find(p => p.id === pid)?.name || pid.slice(0, 8);
  }

  function executorName(botId) {
    if (!botId || botId === 'main') return '毛球（主 Bot）';
    const found = state.instances.find(i => i.id === botId);
    return found ? `小毛球 · ${found.name}` : botId;
  }

  function executorOptions() {
    const activeSubs = getSubbots().filter(s => (s.subbot?.lifecycleState || 'active') === 'active');
    return [
      { id: 'main', name: '毛球（主 Bot）' },
      ...activeSubs.map(s => ({ id: s.id, name: `小毛球 · ${s.name}` }))
    ];
  }

  async function openCreateScheduleDialog(existing = null) {
    const checkersRes = await api('/automations/checkers').catch(() => ({ items: [] }));
    const checkers = checkersRes.items || [];
    const originalChecker = existing?.triggerConfig?.checkerId;
    if (originalChecker && !checkers.some(checker => checker.id === originalChecker)) {
      checkers.unshift({ id: originalChecker, name: '当前检查器未启用' });
    }
    const originId = state.mainThread?.id || state.threads.find(t => t.instanceId === 'main')?.id;
    if (!originId) throw Error('未找到可用的主会话，请先打开对话工作台。');

    const projectOptions = [
      { id: '', name: '个人范围' },
      ...state.projects.map(p => ({ id: p.id, name: '项目 · ' + p.name }))
    ];
    const defaultRunAt = existing?.triggerConfig?.runAt
      ? toDatetimeLocal(existing.triggerConfig.runAt)
      : toDatetimeLocal(new Date(Date.now() + 10 * 60_000).toISOString());

    const fields = [
      { key: 'name', label: '计划名称', value: existing?.name || '', required: true, placeholder: '例如 每日工作简报 / 监控构建结果' },
      ...(!existing ? [{ key: 'projectId', label: '作用范围', options: projectOptions, value: existing?.projectId || '' }] : []),
      {
        key: 'executorBotId', label: '执行 Bot',
        options: executorOptions(),
        value: existing?.executorBotId || 'main'
      },
      {
        key: 'actionKind', label: '执行方式',
        options: existing?.actionKind === 'goal_wake' ? [{ id: 'goal_wake', name: '唤醒关联持续目标' }] : [
          { id: 'reminder', name: '程序提醒（直接通知，不调用模型）' },
          { id: 'agent_turn', name: '自动唤醒执行 Bot（独立会话）' },
          { id: 'deterministic', name: '确定性系统通知' },
          { id: 'dreaming', name: '后台记忆整理（仅毛球主 Bot）' }
        ],
        value: existing?.actionKind || 'reminder'
      },
      { key: 'instruction', label: '任务指令或提醒内容', type: 'textarea', value: existing?.instruction || '', required: true },
      {
        key: 'triggerKind', label: '触发类型',
        options: [
          { id: 'once', name: '单次定时 (once)' },
          { id: 'cron', name: '周期 Cron (cron)' },
          { id: 'interval', name: '固定间隔 (interval)' },
          { id: 'condition', name: '只读条件触发 (condition)' },
          { id: 'event', name: '宿主事件触发 (event)' }
        ],
        value: existing?.triggerKind || 'once'
      },
      { key: 'runAt', label: '单次触发时间', type: 'datetime-local', value: defaultRunAt },
      { key: 'cron', label: 'Cron 表达式（如 0 9 * * 1-5 或 @daily）', value: existing?.triggerConfig?.cron || '0 9 * * *' },
      { key: 'intervalSeconds', label: '间隔秒数（最少 10 秒）', type: 'number', min: 10, max: 2592000, step: 0.001, value: (existing?.triggerConfig?.intervalMs || 300000) / 1000 },
      {
        key: 'checkerId', label: '条件检查器',
        options: checkers.length ? checkers.map(c => ({ id: c.id, name: `${c.name} (${c.id})` })) : [{ id: 'home_query', name: '毛球之家记录检查 (home_query)' }],
        value: existing?.triggerConfig?.checkerId || checkers[0]?.id || 'home_query'
      },
      { key: 'checkerArgs', label: '条件参数 JSON', type: 'textarea', value: JSON.stringify(existing?.triggerConfig?.args || {}, null, 2) },
      { key: 'eventTypes', label: '事件类型（逗号分隔如 run.completed,task.delivery）', value: (existing?.triggerConfig?.eventTypes || ['run.completed', 'task.delivery']).join(',') },
      {
        key: 'notifyPolicy', label: '通知策略',
        options: Object.entries(notifyLabels).map(([id, name]) => ({ id, name })),
        value: existing?.notifyPolicy || 'on_change'
      },
      { key: 'timezone', label: 'IANA 时区', value: existing?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai', required: true, advanced: true },
      {
        key: 'misfirePolicy', label: '错过策略（宿主关闭后恢复）',
        options: [
          { id: 'coalesce', name: '合并为最近一次 (coalesce)' },
          { id: 'skip', name: '跳过已错过 (skip)' },
          { id: 'catch_up', name: '有限补跑 (catch_up)' }
        ],
        value: existing?.misfirePolicy || 'coalesce',
        advanced: true
      },
      { key: 'maxCatchUp', label: '最多补跑次数（仅限补跑策略）', type: 'number', min: 1, max: 10, value: existing?.maxCatchUp ?? 1, required: true, advanced: true },
      {
        key: 'overlapPolicy', label: '上一轮未结束时的策略',
        options: [{ id: 'skip', name: '跳过' }, { id: 'coalesce', name: '合并为一次' }, { id: 'queue', name: '进入队列' }],
        value: existing?.overlapPolicy || 'skip',
        advanced: true
      },
      { key: 'maxQueued', label: '最多排队轮数（仅限排队策略）', type: 'number', min: 1, max: 5, value: existing?.maxQueued ?? 1, required: true, advanced: true },
      { key: 'maxStepsPerRun', label: '单次最大工具步数（1-150）', type: 'number', min: 1, max: 150, value: existing?.budgetConfig?.maxStepsPerRun ?? 35, advanced: true },
      { key: 'maxModelCallsPerRun', label: '单次最大模型调用（1-100）', type: 'number', min: 1, max: 100, value: existing?.budgetConfig?.maxModelCallsPerRun ?? 30, advanced: true },
      { key: 'maxDurationMs', label: '单次最大时长（毫秒，5000-3600000）', type: 'number', min: 5000, max: 3600000, value: existing?.budgetConfig?.maxDurationMs ?? 900000, advanced: true },
      { key: 'maxRunsTotal', label: '总运行次数硬上限（留空不限）', type: 'number', min: 1, max: 100000, value: existing?.budgetConfig?.maxRunsTotal ?? '', advanced: true },
      { key: 'maxModelCallsTotal', label: '累计模型调用硬上限（留空不限）', type: 'number', min: 1, max: 100000, value: existing ? (existing.budgetConfig?.maxModelCallsTotal ?? '') : 500, advanced: true },
      { key: 'maxModelCallsPerDay', label: '24 小时滚动模型调用上限（留空不限）', type: 'number', min: 1, max: 50000, value: existing?.budgetConfig?.maxModelCallsPerDay ?? '', advanced: true }
    ];

    const ui = form(existing ? '编辑自动任务计划' : '新建自动任务计划', fields, existing ? '保存修改' : '创建计划', async values => {
      const triggerKind = values.triggerKind;
      const originalConfig = triggerKind === existing?.triggerKind ? existing.triggerConfig : null;
      let triggerConfig = {};
      if (triggerKind === 'once') {
        triggerConfig = { runAt: originalConfig && values.runAt === defaultRunAt ? originalConfig.runAt : withLocalTimezone(values.runAt) };
      } else if (triggerKind === 'cron') {
        triggerConfig = { cron: values.cron.trim() };
      } else if (triggerKind === 'interval') {
        triggerConfig = { ...(originalConfig ?? { intervalMode: 'fixed' }), intervalMs: Math.round(Number(values.intervalSeconds) * 1000) };
      } else if (triggerKind === 'condition') {
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(values.checkerArgs || '{}'); } catch { throw Error('条件参数须为合法 JSON 对象'); }
        triggerConfig = {
          ...(originalConfig ?? { edgeTriggered: true }),
          checkerId: values.checkerId,
          args: parsedArgs,
          intervalMs: Math.round(Number(values.intervalSeconds) * 1000)
        };
      } else if (triggerKind === 'event') {
        triggerConfig = { ...originalConfig, eventTypes: values.eventTypes.split(',').map(s => s.trim()).filter(Boolean) };
      }
      const budgetConfig = {
        maxStepsPerRun: values.maxStepsPerRun === '' ? undefined : Number(values.maxStepsPerRun),
        maxModelCallsPerRun: values.maxModelCallsPerRun === '' ? undefined : Number(values.maxModelCallsPerRun),
        maxDurationMs: values.maxDurationMs === '' ? undefined : Number(values.maxDurationMs),
        maxRunsTotal: values.maxRunsTotal === '' ? null : Number(values.maxRunsTotal),
        maxModelCallsTotal: values.maxModelCallsTotal === '' ? null : Number(values.maxModelCallsTotal),
        maxModelCallsPerDay: values.maxModelCallsPerDay === '' ? null : Number(values.maxModelCallsPerDay)
      };
      const settings = {
        name: values.name,
        executorBotId: values.executorBotId || 'main',
        actionKind: values.actionKind,
        instruction: values.instruction,
        triggerKind,
        triggerConfig,
        timezone: values.timezone,
        misfirePolicy: values.misfirePolicy,
        maxCatchUp: Number(values.maxCatchUp),
        overlapPolicy: values.overlapPolicy,
        maxQueued: Number(values.maxQueued),
        notifyPolicy: values.notifyPolicy,
        budgetConfig
      };
      if (existing) {
        await api('/automations/schedules/' + url(existing.id), {
          ...settings, expectedRevision: existing.revision
        }, 'PATCH');
        notice('自动任务计划已更新。');
      } else {
        await api('/automations/schedules', {
          ...settings, originThreadId: originId, projectId: values.projectId || null
        });
        notice('自动任务计划已创建。');
      }
      await actions.refresh();
    }, {
      wide: true,
      askBot: actions.promptMainBot ? () => actions.promptMainBot('我想创建一个自动任务计划，请帮我确认触发时间、执行方式和通知策略。') : null,
      askBotLabel: '让小毛球帮我建计划',
      description: '按触发方式只展示相关参数；时区、补跑和预算等细节已收起，也可以直接对话让小毛球帮你创建。'
    });

    const cronPresets = el('div', 'cron-presets',
      el('small', 'muted', '常用频率：'),
      ...[
        ['每天 9:00', '0 9 * * *'],
        ['工作日 9:00', '0 9 * * 1-5'],
        ['每小时整点', '0 * * * *'],
        ['每周一 9:00', '0 9 * * 1']
      ].map(([label, expr]) => btn(label, () => {
        ui.controls.cron.value = expr;
        ui.controls.cron.dispatchEvent(new Event('input', { bubbles: true }));
      }, 'ghost btn-xs'))
    );
    ui.controls.cron?.closest('label')?.after(cronPresets);

    const durationPreview = el('small', 'muted duration-preview');
    const syncDurationPreview = () => {
      const ms = Number(ui.controls.maxDurationMs?.value);
      if (!Number.isFinite(ms) || ms <= 0) {
        durationPreview.textContent = '';
        return;
      }
      const sec = Math.round(ms / 1000);
      durationPreview.textContent = sec >= 60 ? `约 ${(sec / 60).toFixed(sec % 60 === 0 ? 0 : 1)} 分钟` : `约 ${sec} 秒`;
    };
    ui.controls.maxDurationMs?.closest('label')?.append(durationPreview);
    ui.controls.maxDurationMs?.addEventListener('input', syncDurationPreview);
    syncDurationPreview();

    const syncTriggerVisibility = () => {
      const kind = ui.controls.triggerKind.value;
      const show = (key, visible) => {
        const label = ui.controls[key]?.closest('label');
        if (label) label.hidden = !visible;
      };
      show('runAt', kind === 'once');
      show('cron', kind === 'cron');
      cronPresets.hidden = kind !== 'cron';
      show('intervalSeconds', kind === 'interval' || kind === 'condition');
      show('checkerId', kind === 'condition');
      show('checkerArgs', kind === 'condition');
      show('eventTypes', kind === 'event');
    };
    ui.controls.triggerKind.addEventListener('change', syncTriggerVisibility);
    syncTriggerVisibility();
  }

  async function openCreateGoalDialog() {
    const originId = state.mainThread?.id || state.threads.find(t => t.instanceId === 'main')?.id;
    if (!originId) throw Error('未找到可用的主会话。');
    const teamsRes = await api('/teams').catch(() => ({ items: [] }));
    const allTeams = items(teamsRes).filter(t => t.status === 'active');
    const projectOptions = [
      { id: '', name: '个人范围' },
      ...state.projects.map(p => ({ id: p.id, name: '项目 · ' + p.name }))
    ];
    const teamOptions = [
      { id: '', name: '不绑定小组' },
      ...allTeams.map(t => ({ id: t.id, name: `${t.name}（${projectName(t.projectId)}）` }))
    ];
    form('新建持续目标（Goal Engine）', [
      { key: 'title', label: '目标标题', required: true, placeholder: '例如 持续优化检索召回率 / 完成模块实现与验收' },
      { key: 'goalText', label: '原始目标与背景', type: 'textarea', required: true, placeholder: '描述要持续推进的意图、范围与期望结果' },
      {
        key: 'mode', label: '运行模式',
        options: [
          { id: 'goal', name: '达成型目标 (Goal：满足验收条件后自动完成)' },
          { id: 'iteration', name: '持续迭代 (Iteration：分轮实验记录指标，达上限暂停)' },
          { id: 'watch', name: '监控型目标 (Watch：无变化休眠，有条件/事件时唤醒)' }
        ],
        value: 'goal'
      },
      { key: 'projectId', label: '所属项目范围', options: projectOptions, value: '' },
      { key: 'executorBotId', label: '执行 Bot', options: executorOptions(), value: 'main' },
      { key: 'teamId', label: '关联项目协作小组（可选）', options: teamOptions, value: '' },
      { key: 'acceptanceCriteria', label: '验收条件（每行一条）', type: 'textarea', placeholder: '例如：\n相关测试退出码为 0\n交付报告已归档' },
      { ...acceptanceRules(), advanced: true },
      { key: 'constraints', label: '硬性约束（每行一条）', type: 'textarea', placeholder: '例如：\n仅修改指定项目目录\n不得擅自推送', advanced: true },
      { key: 'maxIterations', label: '最大迭代轮数上限（1 - 500）', type: 'number', min: 1, max: 500, value: 12, advanced: true },
      { key: 'maxTotalModelCalls', label: '累计模型调用硬上限', type: 'number', min: 1, max: 5000, value: 80, advanced: true },
      { key: 'maxNoProgress', label: '连续无进展自动暂停阈值（1 - 20 轮）', type: 'number', min: 1, max: 20, value: 3, advanced: true },
      {
        key: 'notifyPolicy', label: '通知策略',
        options: Object.entries(notifyLabels).map(([id, name]) => ({ id, name })),
        value: 'on_change',
        advanced: true
      }
    ], '创建并启动目标', async values => {
      const splitLines = s => String(s || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const created = await api('/goals', {
        title: values.title,
        goalText: values.goalText,
        mode: values.mode,
        originThreadId: originId,
        projectId: values.projectId || null,
        executorBotId: values.executorBotId || 'main',
        teamId: values.teamId || undefined,
        acceptanceCriteria: splitLines(values.acceptanceCriteria),
        acceptanceChecks: readAcceptanceRules(values.acceptanceChecks),
        constraints: splitLines(values.constraints),
        maxNoProgress: Number(values.maxNoProgress),
        notifyPolicy: values.notifyPolicy,
        budgetConfig: {
          maxIterations: Number(values.maxIterations),
          maxTotalModelCalls: Number(values.maxTotalModelCalls)
        }
      });
      notice('持续目标已创建：' + created.title);
      actions.go('#automation?goal=' + url(created.id));
    }, {
      wide: true,
      askBot: actions.promptMainBot ? () => actions.promptMainBot('我想规划一个持续推进的长期目标，请帮我拆解验收条件、约束和迭代预算并创建。') : null,
      askBotLabel: '让毛球帮我规划',
      description: '后台推进在独立执行话题中记录细节，主会话仅接收关键进展摘要；支持指定毛球或小毛球执行，以及绑定项目协作小组。'
    });
  }

  async function openOccurrencesDialog(schedule) {
    const res = await api('/automations/schedules/' + url(schedule.id) + '/occurrences?limit=40');
    const list = res.items || [];
    displayDialog('执行记录 · ' + schedule.name, list.length
      ? list.map(occ => el('article', 'record',
        el('div', 'record-head',
          el('strong', '', localTimeStr(occ.plannedAt)),
          el('span', 'badge ' + badgeTone(occ.status), phase(occ.status))
        ),
        occ.resultSummary ? el('p', 'text', occ.resultSummary) : null,
        occ.error ? el('p', 'form-err', occ.error) : null,
        el('small', 'muted', [
          occ.startedAt ? '开始 ' + at(occ.startedAt) : null,
          occ.finishedAt ? '结束 ' + at(occ.finishedAt) : null,
          occ.usageJson?.reported ? `用量 ${occ.usageJson.totalTokens ?? '?'} tok` : null
        ].filter(Boolean).join(' · ')),
        (occ.taskId || schedule.workThreadId) ? el('div', 'actions',
          occ.taskId ? btn('打开关联任务', async () => { $('dialog').close(); await actions.openTask(occ.taskId); }, 'secondary btn-xs', 'task') : null,
          schedule.workThreadId ? btn('打开执行话题', async () => { $('dialog').close(); await actions.openThread(schedule.workThreadId); }, 'ghost btn-xs', 'chat') : null
        ) : null
      ))
      : [el('p', 'muted', '该计划尚未产生触发记录。')],
    [
      schedule.workThreadId ? btn('打开执行话题', async () => { $('dialog').close(); await actions.openThread(schedule.workThreadId); }, 'secondary', 'chat') : null,
      btn('关闭', () => $('dialog').close(), 'ghost')
    ], { wide: true });
  }

  async function openGoalUpdateDialog(goal) {
    form('调整目标 / 追加指令 · ' + goal.title, [
      { key: 'appendInstruction', label: '向持续目标追加新指令（留空不追加）', type: 'textarea', placeholder: '下一轮推进将读取最新目标版本与你的追加说明' },
      { key: 'acceptanceCriteria', label: '验收条件（每行一条）', type: 'textarea', value: (goal.acceptanceCriteria || []).join('\n') },
      acceptanceRules(goal.acceptanceChecks ?? []),
      { key: 'constraints', label: '硬性约束（每行一条）', type: 'textarea', value: (goal.constraints || []).join('\n') },
      { key: 'maxIterations', label: '最大迭代轮数上限', type: 'number', min: 1, max: 500, value: goal.budgetConfig?.maxIterations ?? 12 },
      { key: 'maxTotalModelCalls', label: '累计模型调用上限', type: 'number', min: 1, max: 5000, value: goal.budgetConfig?.maxTotalModelCalls ?? 80 },
      {
        key: 'notifyPolicy', label: '通知策略',
        options: Object.entries(notifyLabels).map(([id, name]) => ({ id, name })),
        value: goal.notifyPolicy || 'on_change'
      }
    ], '保存更新', async values => {
      const splitLines = s => String(s || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      await api('/goals/' + url(goal.id), {
        expectedRevision: goal.revision,
        appendInstruction: values.appendInstruction?.trim() || undefined,
        acceptanceCriteria: splitLines(values.acceptanceCriteria),
        acceptanceChecks: readAcceptanceRules(values.acceptanceChecks),
        constraints: splitLines(values.constraints),
        notifyPolicy: values.notifyPolicy,
        budgetConfig: {
          maxIterations: Number(values.maxIterations),
          maxTotalModelCalls: Number(values.maxTotalModelCalls)
        }
      }, 'PATCH');
      notice('持续目标已更新至新版本。');
      await actions.refresh();
    }, { wide: true });
  }

  async function drawGoalDetail(goalId, serial) {
    const goal = await api('/goals/' + url(goalId));
    if (!actions.current(serial)) return;

    $('crumb').hidden = false;
    $('crumb').textContent = '自动化中心 / 持续目标';
    $('heading').textContent = goal.title;
    $('subhead').textContent = `${goalModeLabels[goal.mode] || goal.mode} · v${goal.revision} · ${projectName(goal.projectId)}`;
    $('compose').replaceChildren();
    $('tools').replaceChildren(...[
      btn('返回列表', () => actions.go('#automation'), 'ghost btn-sm', 'chevronLeft'),
      goal.management && !goal.management.released && !['completed','cancelled'].includes(goal.status)
        ? btn('交回普通委派', async () => {
          if (!await confirmDialog({ title:'结束本次托管', body:'保留已派发的运行，取消后续阶段与自动验收。', confirmLabel:'交回普通委派' })) return;
          await api('/goals/' + url(goal.id) + '/release', {expectedRevision:goal.revision});
          await actions.refresh();
        }, 'secondary btn-sm') : null,
      btn('打开执行话题', () => actions.openThread(goal.workThreadId), 'secondary btn-sm', 'chat'),
      btn('追加指令 / 调整预算', () => openGoalUpdateDialog(goal), 'secondary btn-sm', 'edit'),
      ['running', 'ready', 'waiting_dependency', 'waiting_schedule'].includes(goal.status)
        ? btn('暂停', async () => { await api('/goals/' + url(goal.id) + '/pause', { expectedRevision: goal.revision }); await actions.refresh(); notice('目标已暂停。'); }, 'secondary btn-sm')
        : null,
      !goal.management?.released && ['draft', 'paused', 'budget_paused', 'blocked', 'failed'].includes(goal.status)
        ? btn('恢复', async () => { await api('/goals/' + url(goal.id) + '/resume', { expectedRevision: goal.revision }); await actions.refresh(); notice('目标已恢复。'); }, 'primary btn-sm')
        : null,
      !goal.management?.released && !['completed', 'cancelled'].includes(goal.status)
        ? btn('推进一轮', async () => { await api('/goals/' + url(goal.id) + '/wake', {}); await actions.refresh(); notice('已触发一轮目标推进。'); }, 'secondary btn-sm', 'refresh')
        : null,
      !['completed', 'cancelled'].includes(goal.status)
        ? btn('停止目标', async () => {
          const ok = await confirmDialog({ title: '停止持续目标', body: `停止「${goal.title}」？后续轮次将不再派发。`, confirmLabel: '确认停止', destructive: true });
          if (!ok) return;
          await api('/goals/' + url(goal.id) + '/stop', { expectedRevision: goal.revision });
          await actions.refresh();
          notice('持续目标已停止。');
        }, 'destructive-ghost btn-sm')
        : null
    ].filter(Boolean));

    const summaryCard = el('section', 'record',
      el('div', 'record-head',
        el('strong', '', '目标状态与原目标'),
        el('span', 'badge ' + badgeTone(goal.status), phase(goal.status))
      ),
      el('p', 'text', goal.goalText),
      goal.management ? el('div','record',
        el('strong','',goal.management.released ? '已交回普通委派' : '本次托管 · ' + goal.management.endpoint),
        el('p','muted','中途检查点 ' + goal.management.checkpoints.length + ' · ' + (goal.management.checkpoints[goal.management.stage]?.decision || '最终验收')),
        ...goal.management.assignments.map(a => el('div','kv-row', el('span','kv-key',a.id+' · '+executorName(a.instanceId)),
          el('span','kv-val',a.deliverable + (a.dependsOn.length ? ' · 依赖 '+a.dependsOn.join('、') : '')),
          a.workThreadId ? btn('查看现场', () => actions.openThread(a.workThreadId), 'secondary btn-xs') : el('span','muted','未派发')))
      ) : null,
      el('div', 'kv-list',
        el('div', 'kv-row', el('span', 'kv-key', '执行 Bot'), el('span', 'kv-val', executorName(goal.executorBotId))),
        goal.teamId ? el('div', 'kv-row', el('span', 'kv-key', '协作小组'), el('span', 'kv-val', goal.teamId)) : null,
        el('div', 'kv-row', el('span', 'kv-key', '当前阶段'), el('span', 'kv-val', goal.currentPhase || 'init')),
        el('div', 'kv-row', el('span', 'kv-key', '已执行迭代'), el('span', 'kv-val', `${goal.iterationCount} 轮 · 连续无进展 ${goal.noProgressStreak}/${goal.maxNoProgress}`)),
        el('div', 'kv-row', el('span', 'kv-key', '累计用量'), el('span', 'kv-val', formatUsage(goal.budgetUsed))),
        el('div', 'kv-row', el('span', 'kv-key', '预算上限'), el('span', 'kv-val', `最多 ${goal.budgetConfig?.maxIterations} 轮 · ${goal.budgetConfig?.maxTotalModelCalls} 次模型调用${goal.budgetConfig?.maxTotalTokens ? ' · ' + goal.budgetConfig.maxTotalTokens + ' tok' : ''}`)),
        el('div', 'kv-row', el('span', 'kv-key', '通知策略'), el('span', 'kv-val', notifyLabels[goal.notifyPolicy] || goal.notifyPolicy)),
        goal.nextWakeAt ? el('div', 'kv-row', el('span', 'kv-key', '下次计划唤醒'), el('span', 'kv-val', localTimeStr(goal.nextWakeAt) + '（等待中，非正在执行）')) : null,
        goal.waitingDependency ? el('div', 'kv-row', el('span', 'kv-key', '等待外部依赖'), el('span', 'kv-val', `${goal.waitingDependency.kind}${goal.waitingDependency.taskId ? ' · 任务 ' + goal.waitingDependency.taskId.slice(0, 8) : ''}${goal.waitingDependency.reason ? ' · ' + goal.waitingDependency.reason : ''}`)) : null
      ),
      goal.pauseReason ? el('p', 'form-err', '暂停 / 阻塞原因：' + goal.pauseReason) : null,
      goal.acceptanceCriteria?.length
        ? el('div', '', el('strong', '', '验收条件'), el('ul', '', ...goal.acceptanceCriteria.map(c => {
          const result = goal.acceptanceResults?.find(item => item.criterion === c);
          return el('li', '', c, el('div', 'muted', acceptanceResultLabel(result)),
            result?.rationale ? el('small', '', result.rationale) : null);
        })))
        : null,
      goal.constraints?.length
        ? el('div', '', el('strong', '', '硬性约束'), el('ul', '', ...goal.constraints.map(c => el('li', '', c))))
        : null,
      goal.userNotes?.length
        ? el('div', '', el('strong', '', '已追加指令'), ...goal.userNotes.map(n => el('small', 'muted', `v${n.revision} (${at(n.at)})：${n.text}`)))
        : null,
      el('div', 'actions',
        btn('删除目标', async () => {
          const ok = await confirmDialog({
            title: '删除持续目标',
            body: `删除「${goal.title}」？若仍有活动运行将同时停止。关联历史与工作话题保留。`,
            confirmLabel: '确认删除',
            destructive: true
          });
          if (!ok) return;
          await api('/goals/' + url(goal.id) + '?confirm=1', null, 'DELETE');
          notice('持续目标已删除。');
          actions.go('#automation');
        }, 'destructive-ghost btn-xs')
      )
    );

    const tasksCard = el('section', 'record',
      el('div', 'record-head', el('strong', '', `关联工作任务（${goal.linkedTasks?.length || 0}）`)),
      ...(goal.linkedTasks?.length ? goal.linkedTasks.map(t => el('div', 'record',
        el('div', 'record-head',
          el('strong', '', t.goal?.slice(0, 80) || t.id),
          el('span', 'badge ' + badgeTone(t.runStatus || t.status), `${phase(t.status)}${t.runStatus ? ' / ' + phase(t.runStatus) : ''}`)
        ),
        btn('打开工作话题', () => actions.openThread(t.workThreadId), 'secondary btn-xs', 'task')
      )) : [el('p', 'muted', '尚未委派工作 Bot 任务。')])
    );

    const evidenceCard = el('section', 'record',
      el('div', 'record-head', el('strong', '', `已核对成果与证据（${goal.evidenceRefs?.length || 0}）`)),
      ...(goal.evidenceRefs?.length ? goal.evidenceRefs.map(ev => el('div', 'kv-row',
        el('span', 'badge online', ev.evidenceKind || 'evidence'),
        el('span', 'kv-val', `${ev.summary}（引用 ${String(ev.refId).slice(0, 12)} · ${at(ev.verifiedAt)}）`)
      )) : [el('p', 'muted', '暂无已核对的证据记录。模型自述不会直接计作验收通过。')])
    );

    const handoffCard = el('section', 'record',
      el('div', 'record-head', el('strong', '', `上下文接力交接记录（${goal.handoffs?.length || 0}）`)),
      ...(goal.handoffs?.length ? goal.handoffs.map(h => el('details', 'fold-card',
        el('summary', '', `Epoch ${h.contextEpoch} · 第 ${h.iterationNumber} 轮 · ${h.phase}${h.invalidated ? '（已失效）' : ''} · ${at(h.createdAt)}`),
        el('small', 'muted', `原因：${h.reason} · 已核对成果 ${h.verifiedAchievements?.length || 0} 条 · 待核对声明 ${h.unverifiedClaims?.length || 0} 条`),
        ...(h.acceptanceResults?.map(result => el('p', 'muted', `${result.criterion} · ${acceptanceResultLabel(result)}`)) ?? []),
        h.nextStep ? el('p', 'text', '建议下一步：' + h.nextStep) : null
      )) : [el('p', 'muted', '尚无跨上下文交接记录。')])
    );

    const iterCard = el('section', 'record',
      el('div', 'record-head', el('strong', '', `迭代记录（${goal.iterations?.length || 0}）`)),
      ...(goal.iterations?.length ? goal.iterations.map(it => el('article', 'record',
        el('div', 'record-head',
          el('strong', '', `第 ${it.iterationNumber} 轮（${it.triggerKind} · Epoch ${it.contextEpoch}）`),
          el('span', 'badge ' + badgeTone(it.status), phase(it.status))
        ),
        it.hypothesis ? el('small', 'muted', '假设：' + it.hypothesis) : null,
        (it.metricsBefore || it.metricsAfter) ? el('small', 'muted', `指标：${it.metricsBefore || '-'} → ${it.metricsAfter || '-'}`) : null,
        it.summary ? el('p', 'text', it.summary) : null,
        it.error ? el('p', 'form-err', it.error) : null,
        el('small', 'muted', [it.startedAt ? at(it.startedAt) : at(it.createdAt), it.progressed ? '有进展' : '无新进展'].join(' · '))
      )) : [el('p', 'muted', '尚未开始第一轮推进。')])
    );

    $('content').replaceChildren(el('div', 'page', summaryCard, tasksCard, evidenceCard, handoffCard, iterCard));
  }

  async function draw(serial) {
    const params = new URLSearchParams((location.hash.split('?')[1] || ''));
    const goalId = params.get('goal');
    if (goalId) {
      await drawGoalDetail(goalId, serial);
      return;
    }

    const filter = params.get('tab') || 'all';
    const data = await api('/automations');
    if (!actions.current(serial)) return;
    latestData = data;

    $('crumb').hidden = true;
    $('heading').textContent = '自动化中心';
    $('subhead').textContent = `${data.goals.length} 个持续目标 · ${data.schedules.length} 个自动计划 · ${data.legacyReminders.length} 条传统提醒`;
    $('compose').replaceChildren();
    $('tools').replaceChildren(
      btn('新建持续目标', () => openCreateGoalDialog(), 'primary btn-sm', 'sparkles'),
      btn('新建自动计划', () => openCreateScheduleDialog(), 'secondary btn-sm', 'clock'),
      btn('刷新', () => actions.refresh(), 'ghost btn-sm', 'refresh')
    );

    const activeGoalsCount = data.goals.filter(g => ['running', 'ready', 'waiting_dependency', 'waiting_schedule', 'waiting_approval'].includes(g.status)).length;
    const activeSchedulesCount = data.schedules.filter(s => s.state === 'active').length;
    const attentionCount = data.goals.filter(g => ['blocked', 'failed', 'budget_paused', 'paused'].includes(g.status)).length
      + data.schedules.filter(s => ['failed', 'budget_paused', 'paused'].includes(s.state)).length;

    const sections = [];
    sections.push(el('div', 'kpi-strip',
      el('div', 'kpi-card', el('small', '', '持续目标'), el('strong', '', String(data.goals.length))),
      el('div', 'kpi-card', el('small', '', '自动计划'), el('strong', '', String(data.schedules.length))),
      el('div', 'kpi-card', el('small', '', '活跃推进 / 启用中'), el('strong', '', String(activeGoalsCount + activeSchedulesCount))),
      el('div', 'kpi-card', el('small', '', '暂停或需关注'), el('strong', '', String(attentionCount)))
    ));
    sections.push(el('div', 'info-callout',
      data.hostNotice || '持续运行与定时触发需要工作台宿主保持运行。'
    ));

    if (actions.promptMainBot) {
      const nlInput = el('input', 'auto-nl-input');
      nlInput.type = 'text';
      nlInput.maxLength = 300;
      nlInput.placeholder = '用一句话描述定时或持续目标，例如：每个工作日早上 9 点汇总项目进展并提醒我…';
      nlInput.setAttribute('aria-label', '用自然语言创建自动化计划或目标');
      const nlSubmit = () => {
        const text = nlInput.value.trim();
        if (!text) {
          nlInput.focus();
          return;
        }
        actions.promptMainBot(`请帮我把下面这个需求整理成合适的自动计划或持续目标，先向我确认触发时间、执行方式和范围后再创建：\n${text}`);
      };
      const nlForm = el('form', 'auto-nl-bar',
        nlInput,
        Object.assign(btn('让毛球代建', () => {}, 'primary btn-sm', 'sparkles'), { type: 'submit' })
      );
      nlForm.onsubmit = event => {
        event.preventDefault();
        nlSubmit();
      };
      sections.push(nlForm);
    }

    if (filter === 'all' || filter === 'goals') {
      const goalNodes = data.goals.length
        ? data.goals.map(g => el('article', 'record',
          el('div', 'record-head',
            el('strong', '', g.title),
            el('span', 'badge ' + badgeTone(g.status), phase(g.status))
          ),
          el('p', 'muted', (g.goalText || '').slice(0, 140)),
          el('div', 'meta-pills',
            metaPill(goalModeLabels[g.mode] || g.mode),
            metaPill(executorName(g.executorBotId)),
            metaPill(projectName(g.projectId)),
            metaPill(`阶段 ${g.currentPhase}`),
            metaPill(`第 ${g.iterationCount} 轮`),
            metaPill(formatUsage(g.budgetUsed)),
            g.nextWakeAt ? metaPill('下次计划 ' + localTimeStr(g.nextWakeAt)) : null
          ),
          g.pauseReason ? el('small', 'form-err', g.pauseReason) : null,
          el('div', 'actions',
            btn('查看详情', () => actions.go('#automation?goal=' + url(g.id)), 'primary btn-xs'),
            btn('执行话题', () => actions.openThread(g.workThreadId), 'secondary btn-xs', 'chat'),
            ['running', 'ready', 'waiting_dependency', 'waiting_schedule'].includes(g.status)
              ? btn('暂停', async () => { await api('/goals/' + url(g.id) + '/pause', { expectedRevision: g.revision }); await actions.refresh(); }, 'secondary btn-xs')
              : null,
            ['draft', 'paused', 'budget_paused', 'blocked', 'failed'].includes(g.status)
              ? btn('恢复', async () => { await api('/goals/' + url(g.id) + '/resume', { expectedRevision: g.revision }); await actions.refresh(); }, 'secondary btn-xs')
              : null,
            !['completed', 'cancelled'].includes(g.status)
              ? btn('停止', async () => { await api('/goals/' + url(g.id) + '/stop', { expectedRevision: g.revision }); await actions.refresh(); notice('目标已停止。'); }, 'destructive-ghost btn-xs')
              : null
          )
        ))
        : [el('p', 'muted', '暂无持续目标。点击右上角「新建持续目标」或在主聊中描述长期任务。')];

      sections.push(el('section', 'page-section', el('h3', '', `持续目标（${data.goals.length}）`), ...goalNodes));
    }

    if (filter === 'all' || filter === 'schedules') {
      const schedNodes = data.schedules.length
        ? data.schedules.map(s => el('article', 'record',
          el('div', 'record-head',
            el('strong', '', s.name),
            el('span', 'badge ' + badgeTone(s.state), phase(s.state))
          ),
          el('p', 'muted', (s.instruction || '').slice(0, 140)),
          el('div', 'meta-pills',
            metaPill(triggerLabels[s.triggerKind] || s.triggerKind),
            metaPill(actionLabels[s.actionKind] || s.actionKind),
            metaPill(executorName(s.executorBotId)),
            metaPill(projectName(s.projectId)),
            metaPill(s.nextRunAt ? `下次计划 ${localTimeStr(s.nextRunAt)} (${s.timezone})` : (s.triggerKind === 'event' ? '监听宿主事件中' : '无下次触发')),
            metaPill(formatUsage(s.budgetUsed))
          ),
          s.lastOutcome ? el('small', 'muted', '最近结果：' + s.lastOutcome) : null,
          s.lastError ? el('small', 'form-err', '异常 / 暂停原因：' + s.lastError) : null,
          el('div', 'actions',
            btn('立即执行', async () => {
              const res = await api('/automations/schedules/' + url(s.id) + '/run', {});
              notice(`已触发执行（状态：${phase(res.status)}）`);
              await actions.refresh();
            }, 'primary btn-xs'),
            s.workThreadId ? btn('执行话题', () => actions.openThread(s.workThreadId), 'secondary btn-xs', 'chat') : null,
            btn('编辑', () => openCreateScheduleDialog(s), 'secondary btn-xs'),
            btn('执行记录', () => openOccurrencesDialog(s), 'secondary btn-xs'),
            s.state === 'active'
              ? btn('暂停', async () => { await api('/automations/schedules/' + url(s.id) + '/pause', { expectedRevision: s.revision }); await actions.refresh(); }, 'secondary btn-xs')
              : null,
            ['paused', 'budget_paused', 'failed'].includes(s.state)
              ? btn('恢复', async () => { await api('/automations/schedules/' + url(s.id) + '/resume', { expectedRevision: s.revision }); await actions.refresh(); }, 'secondary btn-xs')
              : null,
            !['cancelled', 'completed'].includes(s.state)
              ? btn('停止', async () => { await api('/automations/schedules/' + url(s.id) + '/cancel', { expectedRevision: s.revision }); await actions.refresh(); notice('自动计划已停止。'); }, 'destructive-ghost btn-xs')
              : null,
            btn('删除', async () => {
              const ok = await confirmDialog({
                title: '删除自动计划',
                body: `确认删除「${s.name}」？若仍有活动中的执行将同时停止。`,
                confirmLabel: '确认删除',
                destructive: true
              });
              if (!ok) return;
              await api('/automations/schedules/' + url(s.id) + '?confirm=1', null, 'DELETE');
              notice('自动计划已删除。');
              await actions.refresh();
            }, 'destructive-ghost btn-xs')
          )
        ))
        : [el('p', 'muted', '暂无自动任务计划。支持单次定时、Cron 周期、固定间隔、只读条件与事件触发。')];

      sections.push(el('section', 'page-section', el('h3', '', `自动任务计划（${data.schedules.length}）`), ...schedNodes));
    }

    if (filter === 'all' || filter === 'reminders') {
      const remNodes = data.legacyReminders.length
        ? data.legacyReminders.map(r => el('article', 'record',
          el('div', 'record-head',
            el('strong', '', r.body),
            el('span', 'badge ' + badgeTone(r.state), '传统提醒 · ' + ({ open: '待触发', fired: '已触发', cancelled: '已取消', done: '已完成' }[r.state] || r.state))
          ),
          el('small', 'muted', [projectName(r.projectId), r.dueAt ? localTimeStr(r.dueAt) : '未设时间'].join(' · ')),
          el('div', 'actions',
            btn('在事项面板管理', () => daily(r.threadId), 'secondary btn-xs', 'clock')
          )
        ))
        : [el('p', 'muted', '暂无传统一次性提醒。原有 daily_items 提醒仍由同一提醒交付路径触发，不会重复触发。')];

      sections.push(el('section', 'page-section', el('h3', '', `传统一次性提醒（${data.legacyReminders.length}）`), ...remNodes));
    }

    $('content').replaceChildren(el('div', 'page', ...sections));
  }

  return {
    draw,
    openCreateScheduleDialog,
    openCreateGoalDialog,
    getCounts: () => ({
      goals: latestData?.goals?.length ?? 0,
      schedules: latestData?.schedules?.length ?? 0,
      reminders: latestData?.legacyReminders?.length ?? 0
    })
  };
}
