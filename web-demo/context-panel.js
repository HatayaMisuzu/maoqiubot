import { $, api, at, btn, displayDialog, el, form, notice, url } from './lib.js';

const cache = new Map();
const loading = new Set();

export function invalidateContextCache(threadId) {
  if (threadId) cache.delete(threadId);
  else cache.clear();
}

export function getCachedContext(threadId) {
  return cache.get(threadId) || null;
}

export async function loadThreadContext(threadId, onReady) {
  if (!threadId || loading.has(threadId)) return cache.get(threadId) || null;
  loading.add(threadId);
  try {
    const data = await api('/threads/' + url(threadId) + '/context');
    cache.set(threadId, data);
    onReady?.();
    return data;
  } catch (e) {
    cache.set(threadId, { error: e?.message || '无法读取上下文状态' });
    onReady?.();
    return null;
  } finally {
    loading.delete(threadId);
  }
}

export async function openContextSettings(threadId, onChanged, back, opts = {}) {
  const [settings, modelsData, dreaming] = await Promise.all([
    api('/context/settings'),
    api('/chat/models'),
    api('/context/dreaming')
  ]);
  const ctxData = threadId ? await api('/threads/' + url(threadId) + '/context').catch(() => null) : null;
  const externalModels = (modelsData.models || []).filter(m => m.protocol !== 'codex' && m.protocol !== 'plugin' && !m.disabled);
  const compOptions = [
    { id: '', name: '复用当前主聊模型' },
    ...(modelsData.models || []).filter(m => !m.disabled).map(m => ({ id: m.id, name: m.name }))
  ];
  const embOptions = [
    { id: '', name: '未启用（仅全文 + 结构化检索）' },
    ...externalModels.map(m => ({ id: m.id, name: m.name + ' (' + m.model + ')' })),
    ...((ctxData?.availablePlugins?.embeddings || []).map(e => ({ id: e.id, name: '插件 · ' + e.name + ' (' + e.model + ')' })))
  ];
  const sumOptions = [
    { id: '', name: '宿主默认结构化压缩' },
    ...((ctxData?.availablePlugins?.summarizers || []).map(s => ({ id: s.id, name: '插件 · ' + s.name })))
  ];
  const toggleChoices = [{ id: 'off', name: '关闭' }, { id: 'on', name: '开启' }];

  const ui = form('上下文与后台记忆整理配置', [
    { key: 'autoRecall', label: '按需自动召回历史片段', options: toggleChoices, value: settings.autoRecall ? 'on' : 'off' },
    { key: 'dreamingEnabled', label: '后台记忆整理（提议候选，不自动覆盖确认事实）', options: toggleChoices, value: settings.dreamingEnabled ? 'on' : 'off' },
    { key: 'softThresholdRatio', label: '软压缩触发阈值（0.50 - 0.90，默认 0.80 后台异步压缩）', type: 'number', step: '0.01', min: 0.5, max: 0.9, value: settings.softThresholdRatio, advanced: true },
    { key: 'hardThresholdRatio', label: '硬压缩触发阈值（0.65 - 0.98，默认 0.92 立即压缩）', type: 'number', step: '0.01', min: 0.65, max: 0.98, value: settings.hardThresholdRatio, advanced: true },
    { key: 'minRecentTurns', label: '最少保留近期完整轮次（2 - 40，默认 20）', type: 'number', min: 2, max: 40, value: settings.minRecentTurns, advanced: true },
    { key: 'maxRecentTurns', label: '最多保留近期完整轮次（4 - 80，默认 40）', type: 'number', min: 4, max: 80, value: settings.maxRecentTurns, advanced: true },
    { key: 'compactionModelId', label: '独立压缩模型（需已有资料共享权限）', options: compOptions, value: settings.compactionModelId || '', advanced: true },
    { key: 'summarizerId', label: '摘要策略', options: sumOptions, value: settings.summarizerId || '', advanced: true },
    { key: 'recallBudgetRatio', label: '历史召回预算上限占比（0.05 - 0.35）', type: 'number', step: '0.01', min: 0.05, max: 0.35, value: settings.recallBudgetRatio, advanced: true },
    { key: 'embeddingModelId', label: '可选语义 Embedding 提供方', options: embOptions, value: settings.embeddingModelId || '', advanced: true },
    { key: 'embeddingModelName', label: 'Embedding 模型名称（留空沿用所选模型 ID）', value: settings.embeddingModelName || '', placeholder: '例如 text-embedding-3-small', advanced: true },
    { key: 'embeddingPath', label: 'Embedding 接口路径', value: settings.embeddingPath || '/embeddings', placeholder: '/embeddings', advanced: true },
    { key: 'dreamingIntervalMinutes', label: '后台记忆整理周期（分钟，5 - 1440）', type: 'number', min: 5, max: 1440, value: settings.dreamingIntervalMinutes, advanced: true }
  ], '保存配置', async values => {
    await api('/context/settings', {
      softThresholdRatio: Number(values.softThresholdRatio),
      hardThresholdRatio: Number(values.hardThresholdRatio),
      minRecentTurns: Number(values.minRecentTurns),
      maxRecentTurns: Number(values.maxRecentTurns),
      compactionModelId: values.compactionModelId || null,
      summarizerId: values.summarizerId || null,
      autoRecall: values.autoRecall === 'on',
      recallBudgetRatio: Number(values.recallBudgetRatio),
      embeddingModelId: values.embeddingModelId || null,
      embeddingModelName: values.embeddingModelName?.trim() || null,
      embeddingPath: values.embeddingPath?.trim() || '/embeddings',
      dreamingEnabled: values.dreamingEnabled === 'on',
      dreamingIntervalMinutes: Number(values.dreamingIntervalMinutes)
    });
    invalidateContextCache();
    await onChanged?.();
    notice('上下文与记忆整理配置已保存。');
  }, {
    wide: true,
    back,
    askBot: opts.askBot,
    askBotLabel: '让小毛球帮我调优',
    description: `当前后台记忆整理${dreaming.enabled ? '已开启' : '未开启'}（间隔 ${dreaming.intervalMinutes} 分钟）。压缩阈值、保留轮次和向量检索等细节可交给小毛球按需自动调整。`
  });

  ui.save.before(btn('立即整理记忆', async () => {
    const res = await api('/context/dreaming/run', { threadId: threadId || undefined });
    if (res.status === 'failed') throw Error(res.error || '整理失败');
    notice(res.proposedCount > 0
      ? `整理完成：扫描 ${res.scannedMessages} 条消息，新增 ${res.proposedCount} 条待审记忆候选。`
      : `整理完成：扫描 ${res.scannedMessages} 条消息，暂无新增记忆候选。`);
  }, 'secondary', 'sparkles'));
}

export async function openSegmentsAndRecallDialog(threadId, actions, back) {
  const data = await api('/threads/' + url(threadId) + '/context');
  cache.set(threadId, data);

  const searchInput = el('input');
  searchInput.type = 'search';
  searchInput.placeholder = '输入关键词或问题，测试历史混合召回…';
  const searchResults = el('div', 'settings-list');
  const runSearch = async () => {
    const q = searchInput.value.trim();
    if (!q) return;
    searchResults.replaceChildren(el('p', 'muted', '正在检索…'));
    const res = await api('/threads/' + url(threadId) + '/context/retrieve', { query: q, limit: 8 });
    searchResults.replaceChildren(
      el('small', 'muted', `召回模式：${res.ftsEnabled ? 'FTS5' : '关键词回退'} + 结构化${res.semanticEnabled ? ' + 语义向量' : '（语义未启用）'} · 命中 ${res.items.length} 条`),
      ...(res.items.length ? res.items.map(item => el('article', 'record',
        el('div', 'record-head',
          el('strong', '', ({ message: '历史消息', segment: '分段摘要', memory: '长期记忆' }[item.kind] || item.kind) + (item.historical ? ` (旧版本 v${item.revision})` : '')),
          el('span', 'badge', item.channels.join('+'))
        ),
        el('p', 'text', item.excerpt),
        el('small', 'muted', [item.threadTitle, at(item.createdAt), '分数 ' + item.score].filter(Boolean).join(' · ')),
        item.threadId ? el('div', 'actions', btn('打开来源会话', () => {
          $('dialog').close();
          actions.openThread(item.threadId);
        }, 'ghost btn-xs', 'external')) : null
      )) : [el('p', 'muted', '当前授权范围内无可靠命中。')])
    );
  };
  const searchBar = el('div', 'actions', searchInput, btn('检索测试', runSearch, 'secondary btn-sm', 'search'));

  const segNodes = data.segments?.length
    ? data.segments.map(seg => el('details', 'fold-card',
      el('summary', '', `${seg.level > 1 ? `[L${seg.level} 合并] ` : ''}${seg.topic} · ~${seg.tokenEstimate} tokens · ${at(seg.createdAt)}`),
      el('p', 'text', seg.brief),
      seg.constraints?.length ? el('small', 'muted', '约束：' + seg.constraints.join('；')) : null,
      seg.decisions?.length ? el('small', 'muted', '决策：' + seg.decisions.join('；')) : null,
      seg.unresolvedQuestions?.length ? el('small', 'muted', '未决：' + seg.unresolvedQuestions.join('；')) : null,
      el('small', 'muted mono', `来源消息范围：${seg.fromMessageId.slice(0, 8)} … ${seg.throughMessageId.slice(0, 8)}`)
    ))
    : [el('p', 'muted', '本会话尚未生成历史分段摘要。达到预算阈值或点击「立即压缩」后自动归档分段，原消息完整保留。')];

  const recallNodes = data.recalledSources?.length
    ? data.recalledSources.map(src => el('article', 'record',
      el('div', 'record-head',
        el('strong', '', src.kind === 'segment' ? '召回分段' : src.kind === 'memory' ? '召回记忆' : '召回原话'),
        el('span', 'badge', (src.channels || []).join('+') || 'recall')
      ),
      el('p', 'text', src.excerpt),
      el('small', 'muted', [src.threadTitle, at(src.createdAt)].filter(Boolean).join(' · ')),
      src.threadId ? btn('跳转到来源会话', () => {
        $('dialog').close();
        actions.openThread(src.threadId);
      }, 'ghost btn-xs', 'external') : el('small', 'muted', '来源会话不可打开或已移出范围')
    ))
    : [el('p', 'muted', '最近一轮未触发动态历史召回。')];

  displayDialog('历史分段摘要与召回来源', [
    el('h3', '', `历史分段（${data.segments?.length || 0}）`),
    ...segNodes,
    el('h3', '', `最近召回来源（${data.recalledSources?.length || 0}）`),
    ...recallNodes,
    el('h3', '', '混合历史检索测试'),
    searchBar,
    searchResults
  ], [
    btn('立即压缩 (/compact)', async () => {
      const res = await api('/threads/' + url(threadId) + '/context/compact', {});
      invalidateContextCache(threadId);
      notice(res.text || '已完成上下文压缩');
      await openSegmentsAndRecallDialog(threadId, actions, back);
    }, 'primary', 'layers'),
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { wide: true, back });
}

export function renderContextInspectorSection(thread, actions, onRender) {
  if (!thread?.id) return null;
  const cached = cache.get(thread.id);
  if (!cached && !loading.has(thread.id)) {
    void loadThreadContext(thread.id, onRender);
  }

  const section = el('section', 'inspector-section');
  const refreshBtn = btn('刷新', () => {
    invalidateContextCache(thread.id);
    return loadThreadContext(thread.id, onRender);
  }, 'ghost btn-xs', 'refresh');

  section.append(
    el('div', 'inspector-section-title',
      el('span', '', '上下文预算与压缩'),
      refreshBtn
    )
  );

  if (!cached) {
    section.append(el('p', 'muted', '正在读取上下文状态…'));
    return section;
  }
  if (cached.error) {
    section.append(el('p', 'form-err', cached.error));
    return section;
  }

  const b = cached.budget || {};
  const avail = Math.max(1, Number(b.availableInputTokens) || 1);
  const usedTok = b.reportedUsage?.reported && b.reportedUsage.inputTokens != null
    ? Number(b.reportedUsage.inputTokens)
    : Number(b.estimatedInputTokens || 0);
  const metricLabel = b.metricKind === 'reported' ? '供应商实测' : '本地保守估算';
  const pct = Math.max(0, Math.min(100, Math.round((usedTok / avail) * 100)));
  const fillCls = pct >= 85 ? 'usage-fill high' : pct >= 70 ? 'usage-fill warn' : 'usage-fill';

  section.append(
    ...[
      el('div', 'usage-row',
        el('div', 'usage-meta',
          el('span', '', `上下文占用 · ${cached.messageCount} 条消息${cached.segments?.length ? ' · ' + cached.segments.length + ' 分段' : ''}`),
          el('span', '', `${pct}%（${b.metricKind === 'reported' ? '实测' : '估算'}）`)
        ),
        el('div', 'usage-track', Object.assign(el('div', fillCls), { style: `width:${pct}%` }))
      ),
      cached.lastCompaction?.error ? el('small', 'form-err', cached.lastCompaction.error) : null,
      el('div', 'actions',
        btn('立即压缩', async () => {
          const res = await api('/threads/' + url(thread.id) + '/context/compact', {});
          invalidateContextCache(thread.id);
          await loadThreadContext(thread.id, onRender);
          await actions.refresh();
          notice(res.text || '压缩已执行');
        }, 'secondary btn-xs', 'layers'),
        btn('分段与召回', () => openSegmentsAndRecallDialog(thread.id, actions), 'secondary btn-xs', 'search')
      ),
      el('details', 'tech-fold',
        el('summary', '', '技术详情与手动配置'),
        el('div', 'kv-list',
          el('div', 'kv-row', el('span', 'kv-key', '估算用量'), el('span', 'kv-val', `${metricLabel}：${usedTok} / ${avail} tok`)),
          b.reportedUsage?.reported ? el('div', 'kv-row',
            el('span', 'kv-key', '缓存 / 推理'),
            el('span', 'kv-val', (() => {
              const u = b.reportedUsage;
              const parts = [];
              if (typeof u.cachedInputTokens === 'number') {
                const rate = typeof u.cacheHitRate === 'number' ? ` (${Math.round(u.cacheHitRate * 100)}%)` : '';
                parts.push(`命中 ${u.cachedInputTokens}${rate}`);
              } else {
                parts.push('缓存未知');
              }
              if (typeof u.cacheCreationTokens === 'number') parts.push(`写入 ${u.cacheCreationTokens}`);
              if (typeof u.reasoningTokens === 'number') parts.push(`推理 ${u.reasoningTokens}`);
              return parts.join(' · ');
            })())
          ) : null,
          el('div', 'kv-row', el('span', 'kv-key', '原文 / 分段'), el('span', 'kv-val', `${cached.messageCount} 条消息 · ${cached.segments?.length || 0} 分段`)),
          el('div', 'kv-row', el('span', 'kv-key', '索引 / 语义'), el('span', 'kv-val', `${cached.indexedCount} 索引 · ${cached.semanticEnabled ? `向量 ${cached.embeddingCount}` : '全文回退'}`)),
          el('div', 'kv-row', el('span', 'kv-key', '最近压缩'), el('span', 'kv-val',
            cached.lastCompaction?.status
              ? `${({ done: '已压缩', skipped: '无需压缩', failed: '失败', stale: '已过期', cancelled: '已取消' }[cached.lastCompaction.status] || cached.lastCompaction.status)}${cached.lastCompaction.at ? ' · ' + at(cached.lastCompaction.at) : ''}`
              : '尚未触发'))
        ),
        el('div', 'actions',
          btn('重建索引', async () => {
            const res = await api('/threads/' + url(thread.id) + '/context/rebuild', { embeddings: cached.semanticEnabled });
            invalidateContextCache(thread.id);
            await loadThreadContext(thread.id, onRender);
            notice(`索引重建完成：${res.indexedMessages} 条消息，${res.indexedSegments} 个分段。`);
          }, 'ghost btn-xs', 'refresh'),
          btn('上下文配置', () => openContextSettings(thread.id, async () => {
            await loadThreadContext(thread.id, onRender);
            await actions.refresh();
          }, null, {
            askBot: actions.promptMainBot ? () => actions.promptMainBot('请检查当前会话的上下文压缩与后台记忆整理配置，并按需帮我优化。') : null
          }), 'ghost btn-xs', 'sliders')
        )
      )
    ].filter(Boolean)
  );
  return section;
}
