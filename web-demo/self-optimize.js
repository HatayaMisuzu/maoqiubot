import { $, api, at, btn, displayDialog, el, notice, url } from './lib.js';

const categoryLabels = {
  context: '上下文',
  model: '主聊模型',
  policy: '权限与预算',
  bot: '工作 Bot',
  persona: '人格风格',
  automation: '自动化',
  maintenance: '维护巡检'
};

const impactLabels = {
  low: '低风险 · 可随时回滚',
  medium: '中影响 · 可回滚',
  high: '需谨慎核对'
};

const healthMeta = {
  healthy: { label: '状态良好', badge: 'online' },
  attention: { label: '有可优化项', badge: 'working' },
  needs_action: { label: '建议及时处理', badge: 'error' }
};

function renderProposalCard(item, actions, reload) {
  const isPending = item.status === 'pending';
  const isApplied = item.status === 'applied';
  const statusBadge = item.status === 'pending'
    ? el('span', 'badge brand', '待确认')
    : item.status === 'applied'
      ? el('span', 'badge online', '已应用')
      : item.status === 'reverted'
        ? el('span', 'badge', '已回滚')
        : el('span', 'badge', '已忽略');

  const controls = el('div', 'actions');
  if (isPending) {
    controls.append(
      btn(item.actionKind === 'advisory' ? '已知晓' : '一键应用', async () => {
        await api('/workbench/optimizations/' + url(item.id) + '/apply', {});
        notice('已应用优化：' + item.title);
        await actions.onSettingsChanged?.();
        await reload();
      }, 'primary btn-xs', 'zap'),
      btn('忽略', async () => {
        await api('/workbench/optimizations/' + url(item.id) + '/dismiss', {});
        await reload();
      }, 'ghost btn-xs')
    );
  } else if (isApplied && item.rollbackSnapshot) {
    controls.append(
      btn('撤销回滚', async () => {
        await api('/workbench/optimizations/' + url(item.id) + '/revert', {});
        notice('已回滚优化：' + item.title);
        await actions.onSettingsChanged?.();
        await reload();
      }, 'secondary btn-xs', 'undo')
    );
  }

  return el('article', 'record opt-card',
    el('div', 'record-head',
      el('strong', '', item.title),
      el('div', 'actions',
        el('span', 'badge', categoryLabels[item.category] || item.category),
        statusBadge
      )
    ),
    el('p', 'text', item.rationale),
    el('small', 'muted', [
      impactLabels[item.impact] || '',
      item.appliedAt ? '应用于 ' + at(item.appliedAt) : item.revertedAt ? '回滚于 ' + at(item.revertedAt) : at(item.createdAt)
    ].filter(Boolean).join(' · ')),
    controls.childElementCount ? controls : null
  );
}

export async function openSelfOptimizeDialog(actions, back, { runFresh = false } = {}) {
  const threadId = actions.currentThreadId?.() || undefined;
  let diag = null;
  let listData = null;

  if (runFresh) {
    diag = await api('/workbench/diagnostics', { threadId, recordProposals: true });
    listData = await api('/workbench/optimizations?status=all');
  } else {
    const initial = await api('/workbench/diagnostics');
    diag = initial.latest;
    listData = { items: initial.optimizations || [] };
    if (!diag) {
      diag = await api('/workbench/diagnostics', { threadId, recordProposals: true });
      listData = await api('/workbench/optimizations?status=all');
    }
  }

  const reload = (fresh = false) => openSelfOptimizeDialog(actions, back, { runFresh: fresh });
  const items = listData.items || [];
  const pending = items.filter(i => i.status === 'pending');
  const history = items.filter(i => i.status !== 'pending');
  const meta = healthMeta[diag?.health || 'healthy'] || healthMeta.healthy;

  const hero = el('section', 'opt-hero',
    el('div', 'opt-hero-top',
      el('div', 'opt-hero-title',
        el('span', 'opt-score', String(diag?.score ?? 100)),
        el('div', '',
          el('div', 'actions',
            el('h3', '', '工作台健康度'),
            el('span', 'badge ' + meta.badge, meta.label)
          ),
          el('p', 'muted', diag?.summary || '工作台运行正常。')
        )
      ),
      el('div', 'actions',
        btn('立即自检', () => reload(true), 'secondary btn-sm', 'refresh'),
        actions.promptMainBot ? btn('让小毛球深度优化', () => {
          $('dialog').close();
          actions.promptMainBot('请先对当前工作台做一次全面自检，分析上下文、模型、记忆整理、工具预算和工作 Bot 的配置，给出最值得调整的优化建议。');
        }, 'primary btn-sm', 'sparkles') : null
      )
    ),
    el('small', 'muted', '所有已隐藏的高级设置都已托管给小毛球。你可以直接一键采纳下方提案，或在对话里用自然语言提出要求；每次自动调整均支持随时回滚。')
  );

  const findings = diag?.findings || [];
  const findingsNode = findings.length
    ? el('details', 'tech-fold',
      el('summary', '', `巡检发现（${findings.length} 项）`),
      el('div', 'settings-list', ...findings.map(f => el('div', 'record',
        el('div', 'record-head',
          el('strong', '', f.title),
          el('span', 'badge ' + (f.severity === 'error' ? 'error' : f.severity === 'warn' ? 'question' : 'info'),
            f.severity === 'error' ? '需处理' : f.severity === 'warn' ? '建议关注' : '提示')
        ),
        el('small', 'muted', f.detail)
      )))
    )
    : null;

  const pendingSection = el('section', 'settings-list',
    el('h3', '', `待确认优化提案（${pending.length}）`),
    ...(pending.length
      ? pending.map(item => renderProposalCard(item, actions, () => reload(false)))
      : [el('p', 'muted', '当前暂无待处理的自动优化提案。有需要时可直接告诉小毛球你想改善什么体验。')])
  );

  const historySection = history.length
    ? el('details', 'tech-fold',
      el('summary', '', `历史优化与回滚记录（${history.length}）`),
      el('div', 'settings-list', ...history.map(item => renderProposalCard(item, actions, () => reload(false))))
    )
    : null;

  displayDialog('自检与自优化中心', [
    hero,
    pendingSection,
    findingsNode,
    historySection
  ], [
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { wide: true, back });
}
