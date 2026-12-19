import { api, btn, confirmDialog, displayDialog, el, icon, notice } from './lib.js';
import { desktopSettings } from './desktop-settings.js';
import { mountAgentMonitor } from './agent-monitor.js';

const ADAPTER_LABELS = { codex: 'Codex', dsh: 'DSH', hermes: 'Hermes', antigravity: 'Antigravity' };
const APPLY_LABELS = {
  unconfigured: ['未绑定', ''],
  saved: ['已保存待应用', 'brand'],
  pending_apply: ['任务运行中·待生效', 'working'],
  applied: ['已应用', 'online'],
  verified: ['已实测验证', 'online'],
  failed: ['应用失败', 'error']
};

function statusBadgeFor(state) {
  const [label, cls] = APPLY_LABELS[state] || [state || '未知', ''];
  return el('span', 'badge' + (cls ? ' ' + cls : ''), label);
}

function parseModelInput(raw) {
  return String(raw || '')
    .split(/[\n,]+/)
    .map(v => v.trim())
    .filter(Boolean)
    .map(id => ({ id, label: id, source: 'manual' }));
}

export async function agentManagement(onUpdated, onBotSettings, opts = {}) {
  const desktop = window.maoqiuDesktop;
  const isDesktop = Boolean(desktop?.settings);

  let overview = { providers: [], instances: [] };
  let desktopInfo = null;
  let reqSeq = 0;
  let pollTimer = null;
  let pollDelay = 4000;
  let pollErrorText = '';
  let dialog = null;

  const dirtyInstances = new Set();
  const instanceDrafts = new Map();
  const instanceFeedback = new Map();
  let editingProviderId = null;
  let providerFormDirty = false;
  let migrationPreviewData = null;
  let customMigrationRoot = '';

  const heroStatus = el('small', 'muted', '正在加载外接 Agent 模型与供应商状态…');
  heroStatus.setAttribute('role', 'status');
  const heroBadge = el('span', 'badge online', '原生内置');
  const refreshBtn = btn('刷新', () => void refreshAll(true), 'secondary btn-sm', 'refresh');

  const hero = el('section', 'agent-hub-hero',
    el('div', 'agent-hub-hero-top',
      el('div', 'agent-hub-hero-title',
        el('span', 'agent-hub-mark', icon('yarn')),
        el('div', '',
          el('div', 'actions', el('h3', '', '外接 Agent 模型与供应商'), heroBadge),
          heroStatus
        )
      ),
      refreshBtn
    )
  );

  const instancesWrap = el('div', 'settings-list');
  const monitorWrap = el('div', 'settings-list');
  const providersListWrap = el('div', 'settings-list');
  const providerFormWrap = el('div', 'settings-list');
  const usageWrap = el('div', 'settings-list');
  const diagnosticsWrap = el('div', 'settings-list');

  const tabInstances = el('div', 'settings-list', hero, instancesWrap, monitorWrap);
  const tabProviders = el('div', 'settings-list', providerFormWrap, providersListWrap);
  const tabUsage = el('div', 'settings-list', usageWrap);
  const tabDiagnostics = el('div', 'settings-list', diagnosticsWrap);

  tabProviders.hidden = true;
  tabUsage.hidden = true;
  tabDiagnostics.hidden = true;

  const tabButtons = {
    instances: btn('实例与模型', () => setTab('instances'), 'active'),
    providers: btn('供应商目录', () => setTab('providers'), ''),
    usage: btn('用量与统计', () => setTab('usage'), ''),
    diagnostics: btn('诊断与迁移', () => setTab('diagnostics'), '')
  };
  const tabsBar = el('div', 'dialog-tabs', tabButtons.instances, tabButtons.providers, tabButtons.usage, tabButtons.diagnostics);

  function setTab(next) {
    for (const [key, button] of Object.entries(tabButtons)) {
      button.className = key === next ? 'active' : '';
    }
    tabInstances.hidden = next !== 'instances';
    tabProviders.hidden = next !== 'providers';
    tabUsage.hidden = next !== 'usage';
    tabDiagnostics.hidden = next !== 'diagnostics';
  }

  function draftFor(plan) {
    if (!dirtyInstances.has(plan.instanceId)) {
      instanceDrafts.set(plan.instanceId, {
        providerId: plan.binding?.providerId ?? plan.resolved.providerId ?? '',
        defaultModel: plan.binding?.defaultModel ?? plan.resolved.modelId ?? '',
        defaultEffort: plan.binding?.defaultEffort ?? plan.resolved.reasoningEffort ?? ''
      });
    }
    return instanceDrafts.get(plan.instanceId);
  }

  function renderInstances() {
    const items = overview.instances || [];
    if (!items.length) {
      instancesWrap.replaceChildren(
        el('div', 'record',
          el('strong', '', '暂无已登记的 Codex / DSH / Hermes / Antigravity 实例'),
          el('small', 'muted', isDesktop
            ? '可先在「执行实例与工作区」中登记外接 Agent，再回到此处管理供应商、默认模型与推理强度。'
            : '当前为浏览器模式；外接 Agent 实例需由本机或远程连接器接入后在此查看与管理。')
        )
      );
      return;
    }

    const cards = items.map(plan => {
      const draft = draftFor(plan);
      const matchingProviders = (overview.providers || []).filter(p => p.adapterKey === plan.adapterKey && (p.enabled || p.id === draft.providerId));
      const selectedProv = matchingProviders.find(p => p.id === draft.providerId) || plan.provider;

      const providerSelect = el('select', '');
      for (const p of matchingProviders) {
        const opt = el('option', '', `${p.name}${p.enabled ? '' : '（已停用）'}`);
        opt.value = p.id;
        providerSelect.append(opt);
      }
      if (draft.providerId) providerSelect.value = draft.providerId;
      providerSelect.onchange = () => {
        draft.providerId = providerSelect.value;
        dirtyInstances.add(plan.instanceId);
      };

      const modelOptions = [];
      const seenModels = new Set();
      for (const m of [...(plan.availableModels || []), ...(selectedProv?.models || []), ...(selectedProv?.cachedModels || [])]) {
        if (!m?.id || m.disabled || seenModels.has(m.id)) continue;
        seenModels.add(m.id);
        modelOptions.push(m);
      }

      const modelSelect = el('select', '', (() => {
        const o = el('option', '', '跟随供应商 / 原生默认');
        o.value = '';
        return o;
      })());
      for (const m of modelOptions) {
        const o = el('option', '', `${m.label || m.id}${m.source === 'manual' ? '（手动）' : ''}`);
        o.value = m.id;
        modelSelect.append(o);
      }
      if (draft.defaultModel && !seenModels.has(draft.defaultModel)) {
        const customOpt = el('option', '', `${draft.defaultModel}（自定义）`);
        customOpt.value = draft.defaultModel;
        modelSelect.append(customOpt);
      }
      modelSelect.value = draft.defaultModel || '';

      const manualModelInput = el('input', '');
      manualModelInput.type = 'text';
      manualModelInput.placeholder = '或直接输入自定义模型 ID（如 gpt-5-codex）';
      manualModelInput.value = draft.defaultModel || '';

      modelSelect.onchange = () => {
        draft.defaultModel = modelSelect.value;
        manualModelInput.value = modelSelect.value;
        dirtyInstances.add(plan.instanceId);
      };
      manualModelInput.oninput = () => {
        draft.defaultModel = manualModelInput.value.trim();
        dirtyInstances.add(plan.instanceId);
      };

      const efforts = plan.supportedEfforts || [];
      const effortSelect = el('select', '', (() => {
        const o = el('option', '', efforts.length ? '跟随默认推理强度' : '当前后端未声明推理强度选项');
        o.value = '';
        return o;
      })());
      for (const eff of efforts) {
        const o = el('option', '', eff);
        o.value = eff;
        effortSelect.append(o);
      }
      if (draft.defaultEffort && !efforts.includes(draft.defaultEffort)) {
        const extra = el('option', '', draft.defaultEffort);
        extra.value = draft.defaultEffort;
        effortSelect.append(extra);
      }
      effortSelect.value = draft.defaultEffort || '';
      effortSelect.disabled = !efforts.length && plan.adapterKey === 'hermes';
      effortSelect.onchange = () => {
        draft.defaultEffort = effortSelect.value;
        dirtyInstances.add(plan.instanceId);
      };

      const feedback = el('small', 'muted', instanceFeedback.get(plan.instanceId) || '');
      feedback.setAttribute('role', 'status');
      feedback.hidden = !feedback.textContent;
      const setFeedback = msg => {
        instanceFeedback.set(plan.instanceId, msg);
        feedback.textContent = msg;
        feedback.hidden = !msg;
      };

      const saveBtn = btn('保存默认', async () => {
        try {
          await api(`/agent-models/instances/${encodeURIComponent(plan.instanceId)}/defaults`, {
            adapterKey: plan.adapterKey,
            providerId: draft.providerId || null,
            defaultModel: draft.defaultModel || null,
            defaultEffort: draft.defaultEffort || null
          }, 'POST');
          dirtyInstances.delete(plan.instanceId);
          setFeedback('默认配置已保存（未中断当前任务，点击「局部应用」使之生效）。');
          await refreshAll(true);
        } catch (error) {
          setFeedback('保存失败：' + error.message);
        }
      }, 'secondary btn-sm');

      const applyBtn = btn('局部应用', async () => {
        try {
          if (dirtyInstances.has(plan.instanceId)) {
            await api(`/agent-models/instances/${encodeURIComponent(plan.instanceId)}/defaults`, {
              adapterKey: plan.adapterKey,
              providerId: draft.providerId || null,
              defaultModel: draft.defaultModel || null,
              defaultEffort: draft.defaultEffort || null
            }, 'POST');
            dirtyInstances.delete(plan.instanceId);
          }
          const res = await api(`/agent-models/instances/${encodeURIComponent(plan.instanceId)}/apply`, {}, 'POST');
          setFeedback(res.message || (res.applied ? '已局部应用。' : '已挂起等待生效。'));
          await refreshAll(true);
          await onUpdated?.();
        } catch (error) {
          setFeedback('应用失败：' + error.message);
        }
      }, 'primary btn-sm', 'refresh');

      const discoverBtn = btn('刷新模型', async () => {
        setFeedback('正在发现可用模型…');
        try {
          const res = await api('/agent-models/discover', {
            instanceId: plan.instanceId,
            providerId: draft.providerId || undefined
          }, 'POST');
          setFeedback(res.ok
            ? (res.models?.length ? `已发现 ${res.models.length} 个模型（来源：${res.source}）。` : (res.emptyReason || '模型列表为空，可手动输入模型 ID。'))
            : `模型发现失败（已保留原有缓存）：${res.error || '未知错误'}`);
          await refreshAll(true);
        } catch (error) {
          setFeedback('发现失败：' + error.message);
        }
      }, 'ghost btn-sm');

      const runTest = async kind => {
        setFeedback(`正在执行 ${kind} 分层测试…`);
        try {
          const res = await api(`/agent-models/instances/${encodeURIComponent(plan.instanceId)}/test`, {
            kind,
            modelId: draft.defaultModel || undefined,
            reasoningEffort: draft.defaultEffort || undefined
          }, 'POST');
          setFeedback(`[${res.ok ? '通过' : '失败'}/${res.stage}] ${res.message}`);
          await refreshAll(true);
        } catch (error) {
          setFeedback('测试异常：' + error.message);
        }
      };

      const testConfigBtn = btn('测配置', () => void runTest('config'), 'ghost btn-sm');
      const testHandshakeBtn = btn('测握手', () => void runTest('handshake'), 'ghost btn-sm');
      const testDiscoverBtn = btn('测发现', () => void runTest('discover'), 'ghost btn-sm');
      const testInferenceBtn = btn('测推理', () => void runTest('inference'), 'ghost btn-sm', 'zap');

      const canRollback = Boolean(
        plan.binding?.previousBinding ||
        (plan.binding?.appliedBinding && (plan.binding.applyState === 'failed' || plan.binding.isolatedReason || plan.savedIntent?.hasUnappliedChanges))
      );
      const rollbackBtn = canRollback ? btn('回滚上次', async () => {
        try {
          const res = await api(`/agent-models/instances/${encodeURIComponent(plan.instanceId)}/rollback`, {}, 'POST');
          dirtyInstances.delete(plan.instanceId);
          setFeedback(res.message || '已回滚至上一份已应用配置。');
          await refreshAll(true);
        } catch (error) {
          setFeedback('回滚失败：' + error.message);
        }
      }, 'ghost btn-sm', 'undo') : null;

      const resetBtn = btn('重置默认', async () => {
        const ok = await confirmDialog({
          title: '重置实例默认模型配置？',
          body: `将把「${plan.instanceName}」的持久化绑定重置为内置默认供应商并清空默认模型/推理强度。`,
          confirmLabel: '确认重置'
        });
        if (!ok) return;
        try {
          await api(`/agent-models/instances/${encodeURIComponent(plan.instanceId)}/reset`, { scope: 'instance' }, 'POST');
          dirtyInstances.delete(plan.instanceId);
          setFeedback('已重置为内置默认配置（点击「局部应用」生效）。');
          await refreshAll(true);
        } catch (error) {
          setFeedback('重置失败：' + error.message);
        }
      }, 'ghost btn-sm');

      const infoLines = [
        el('small', 'muted mono',
          `已生效供应商：${plan.activeProviderId || '未指定'} · 解析模型=${plan.resolved.modelId || '跟随原生默认'}` +
          (plan.resolved.reasoningEffort ? ` · 推理=${plan.resolved.reasoningEffort}` : '')),
        plan.savedIntent?.hasUnappliedChanges ? el('small', 'muted',
          `已保存意图（v${plan.savedIntent.configVersion}，尚未替换生效配置）：供应商=${plan.savedIntent.providerId || '默认'} · 模型=${plan.savedIntent.defaultModel || '默认'}`) : null,
        plan.isolatedReason ? el('small', 'muted', `⚠ 恢复隔离中：${plan.isolatedReason}`) : null,
        el('small', 'muted',
          `实际回执：${plan.effective.modelId || '待执行确认'}` +
          (plan.effective.reasoningEffort ? ` · 推理 ${plan.effective.reasoningEffort}` : '') +
          `（阶段=${plan.effective.stage || 'unverified'} · 模型${plan.effective.modelConfirmed ? '已确认' : '未确认'} · 推理强度${plan.effective.effortConfirmed ? '已确认' : '未确认'}${plan.effective.rerouted ? ' · 已发生原生改路由' : ''}）`)
      ].filter(Boolean);
      if (plan.discovery?.emptyReason) {
        infoLines.push(el('small', 'muted', '模型目录提示：' + plan.discovery.emptyReason));
      }
      if (plan.binding?.lastTest) {
        infoLines.push(el('small', 'muted',
          `最近测试（${plan.binding.lastTest.kind}）：${plan.binding.lastTest.ok ? '通过' : '失败'} · ${plan.binding.lastTest.message}`));
      }
      for (const c of plan.conflicts || []) {
        infoLines.push(el('small', 'muted', '冲突提示：' + c));
      }
      for (const w of plan.warnings || []) {
        infoLines.push(el('small', 'muted', '提示：' + w));
      }

      return el('div', 'record',
        el('div', 'record-head',
          el('strong', '', `${plan.instanceName} (${ADAPTER_LABELS[plan.adapterKey] || plan.adapterKey})`),
          el('div', 'actions',
            el('span', 'badge ' + (plan.online ? 'online' : ''), plan.online ? '在线' : '离线'),
            plan.busy ? el('span', 'badge working', `运行中 (${plan.activeRunCount})`) : null,
            statusBadgeFor(plan.status)
          )
        ),
        ...infoLines,
        el('label', 'field', el('span', 'field-label', '绑定供应商'), providerSelect),
        el('label', 'field', el('span', 'field-label', '默认模型'), modelSelect),
        el('label', 'field', el('span', 'field-label', '或手动指定自定义模型 ID（可选）'), manualModelInput),
        el('label', 'field', el('span', 'field-label', '默认推理强度'), effortSelect),
        feedback,
        el('div', 'actions', saveBtn, applyBtn, discoverBtn, testConfigBtn, testHandshakeBtn, testDiscoverBtn, testInferenceBtn, rollbackBtn, resetBtn)
      );
    });

    instancesWrap.replaceChildren(
      el('h3', '', '外接 Agent 实例模型绑定'),
      ...cards
    );
  }

  function renderProviderEditor(editing) {
    const isEdit = Boolean(editing);
    const isBuiltin = Boolean(editing && editing.source === 'builtin');
    const nameInput = el('input', '');
    nameInput.type = 'text';
    nameInput.placeholder = '例如：公司中转 Codex / 官方登录';
    nameInput.value = editing?.name || '';

    const adapterSelect = el('select', '',
      (() => { const o = el('option', '', 'Codex'); o.value = 'codex'; return o; })(),
      (() => { const o = el('option', '', 'DSH'); o.value = 'dsh'; return o; })(),
      (() => { const o = el('option', '', 'Hermes'); o.value = 'hermes'; return o; })(),
      (() => { const o = el('option', '', 'Antigravity'); o.value = 'antigravity'; return o; })()
    );
    adapterSelect.value = editing?.adapterKey || 'codex';
    adapterSelect.disabled = isEdit;

    const storageCap = overview.credentialStorage || { mode: 'local_file_restricted', label: '本机凭据存储', description: '' };
    const authSelect = el('select', '',
      (() => { const o = el('option', '', `API Key（${storageCap.label}）`); o.value = 'api_key'; return o; })(),
      (() => { const o = el('option', '', '环境变量（env_key）'); o.value = 'env_key'; return o; })(),
      (() => { const o = el('option', '', '官方账号登录（Official）'); o.value = 'official'; return o; })(),
      (() => { const o = el('option', '', '原生配置（Native）'); o.value = 'native'; return o; })()
    );
    authSelect.value = editing?.authMode || 'api_key';
    authSelect.disabled = isBuiltin;

    const baseUrlInput = el('input', '');
    baseUrlInput.type = 'text';
    baseUrlInput.placeholder = 'https://api.example.com/v1';
    baseUrlInput.value = editing?.baseUrl || '';
    baseUrlInput.disabled = isBuiltin;

    const wireApiInput = el('input', '');
    wireApiInput.type = 'text';
    wireApiInput.placeholder = 'responses';
    wireApiInput.value = editing?.wireApi || (adapterSelect.value === 'codex' ? 'responses' : '');
    wireApiInput.disabled = isBuiltin;

    const envKeyInput = el('input', '');
    envKeyInput.type = 'text';
    envKeyInput.placeholder = '例如 OPENAI_API_KEY（可选）';
    envKeyInput.value = editing?.envKeyName || '';
    envKeyInput.disabled = isBuiltin;

    const apiKeyInput = el('input', '');
    apiKeyInput.type = 'password';
    apiKeyInput.autocomplete = 'new-password';
    apiKeyInput.placeholder = editing?.hasCredential ? '已保存凭据（留空保持不变，输入新密钥则覆盖）' : '输入 API Key（只写不回显）';
    apiKeyInput.disabled = isBuiltin;

    const defaultModelInput = el('input', '');
    defaultModelInput.type = 'text';
    defaultModelInput.placeholder = '可选默认模型 ID';
    defaultModelInput.value = editing?.defaultModel || '';

    const defaultEffortInput = el('input', '');
    defaultEffortInput.type = 'text';
    defaultEffortInput.placeholder = '可选默认推理强度（如 low / medium / high / xhigh）';
    defaultEffortInput.value = editing?.defaultEffort || '';

    const manualModelsInput = el('textarea', '');
    manualModelsInput.rows = 2;
    manualModelsInput.placeholder = '手动模型列表（每行或逗号分隔，如 gpt-5-codex, gpt-5）';
    manualModelsInput.value = (editing?.models || []).filter(m => !m.disabled).map(m => m.id).join('\n');

    const headersInput = el('textarea', '');
    headersInput.rows = 2;
    headersInput.placeholder = '{"X-Title": "MaoQiu", "User-Agent": "maoqiu/1.0"}（仅非敏感请求头，清空保存可移除旧头）';
    headersInput.value = editing?.headers && Object.keys(editing.headers).length ? JSON.stringify(editing.headers, null, 2) : '';
    headersInput.disabled = isBuiltin;

    const clearCredBox = el('input', '');
    clearCredBox.type = 'checkbox';
    clearCredBox.checked = false;
    clearCredBox.disabled = isBuiltin || !editing?.hasCredential || editing?.authMode !== 'api_key';

    const enabledBox = el('input', '');
    enabledBox.type = 'checkbox';
    enabledBox.checked = editing ? Boolean(editing.enabled) : true;
    enabledBox.disabled = isBuiltin;

    for (const ctrl of [nameInput, adapterSelect, authSelect, baseUrlInput, wireApiInput, envKeyInput, apiKeyInput, defaultModelInput, defaultEffortInput, manualModelsInput, headersInput, clearCredBox, enabledBox]) {
      ctrl.addEventListener('input', () => { providerFormDirty = true; });
      ctrl.addEventListener('change', () => { providerFormDirty = true; });
    }

    const msg = el('small', 'muted');
    msg.setAttribute('role', 'status');

    const saveBtn = btn(isEdit ? '保存供应商修改' : '添加供应商', async () => {
      try {
        let parsedHeaders = {};
        if (headersInput.value.trim()) {
          let rawH;
          try { rawH = JSON.parse(headersInput.value.trim()); }
          catch { throw Error('自定义请求头须为合法 JSON 对象。'); }
          if (!rawH || typeof rawH !== 'object' || Array.isArray(rawH)) {
            throw Error('自定义请求头须为 JSON 对象。');
          }
          parsedHeaders = rawH;
        }
        const res = await api('/agent-models/providers', {
          ...(isEdit ? { id: editing.id } : {}),
          name: nameInput.value.trim(),
          adapterKey: adapterSelect.value,
          authMode: authSelect.value,
          baseUrl: baseUrlInput.value.trim() || null,
          wireApi: wireApiInput.value.trim() || null,
          envKeyName: envKeyInput.value.trim() || null,
          ...(apiKeyInput.value.trim() ? { apiKey: apiKeyInput.value.trim() } : {}),
          ...(clearCredBox.checked ? { clearCredential: true } : {}),
          headers: parsedHeaders,
          defaultModel: defaultModelInput.value.trim() || null,
          defaultEffort: defaultEffortInput.value.trim() || null,
          models: parseModelInput(manualModelsInput.value),
          enabled: enabledBox.checked
        }, 'POST');
        providerFormDirty = false;
        editingProviderId = null;
        apiKeyInput.value = '';
        notice(res.credentialClearedOnOriginChange
          ? '供应商已保存；因端点域名变更，已自动清空旧密钥以防误发，请重新录入新密钥。'
          : '供应商配置已保存。');
        await refreshAll(true);
      } catch (error) {
        msg.textContent = error.message;
      }
    }, 'primary btn-sm');

    const cancelBtn = isEdit ? btn('取消编辑', () => {
      providerFormDirty = false;
      editingProviderId = null;
      renderProviders();
    }, 'ghost btn-sm') : null;

    providerFormWrap.replaceChildren(
      el('div', 'record',
        el('div', 'record-head',
          el('strong', '', isEdit ? `编辑供应商：${editing.name}` : '新增外接 Agent 供应商'),
          isBuiltin ? el('span', 'badge', '内置引导项') : null
        ),
        el('label', 'field', el('span', 'field-label', '显示名称'), nameInput),
        el('label', 'field', el('span', 'field-label', '适配 Agent'), adapterSelect),
        el('label', 'field', el('span', 'field-label', '认证方式'), authSelect),
        el('label', 'field', el('span', 'field-label', 'Base URL（自定义端点）'), baseUrlInput),
        el('label', 'field', el('span', 'field-label', 'Wire API / 协议'), wireApiInput),
        el('label', 'field', el('span', 'field-label', '环境变量名（可选）'), envKeyInput),
        el('label', 'field', el('span', 'field-label', 'API Key（只写不回显）'), apiKeyInput),
        isEdit && !isBuiltin && editing?.authMode === 'api_key' && editing?.hasCredential
          ? el('label', 'check-row', clearCredBox, el('span', '', '清除已保存的 API Key'))
          : null,
        el('label', 'field', el('span', 'field-label', '默认模型（可选）'), defaultModelInput),
        el('label', 'field', el('span', 'field-label', '默认推理强度（可选）'), defaultEffortInput),
        el('label', 'field', el('span', 'field-label', '手动维护模型列表'), manualModelsInput),
        el('details', 'fold-card',
          el('summary', '', '高级原生请求头（按 Agent 原生格式写入 http_headers / headers / extra_headers）'),
          el('label', 'field', el('span', 'field-label', '非敏感自定义请求头 JSON'), headersInput)
        ),
        el('label', 'check-row', enabledBox, el('span', '', '启用此供应商')),
        msg,
        el('div', 'actions', saveBtn, cancelBtn)
      )
    );
  }

  function renderProviders() {
    const list = overview.providers || [];
    const editing = editingProviderId ? list.find(p => p.id === editingProviderId) : null;
    if (!providerFormDirty) {
      renderProviderEditor(editing || null);
    }

    const cards = list.map(p => {
      const credLabel = p.authMode === 'official'
        ? '官方登录'
        : p.authMode === 'native'
          ? '原生配置'
          : p.hasCredential
            ? '凭据已配置'
            : '未配置凭据';
      const editBtn = btn('编辑', () => {
        providerFormDirty = false;
        editingProviderId = p.id;
        renderProviders();
      }, 'secondary btn-sm', 'edit');

      const discoverBtn = p.baseUrl ? btn('发现模型', async () => {
        try {
          const res = await api('/agent-models/discover', { providerId: p.id }, 'POST');
          notice(res.ok ? `已发现 ${res.models?.length || 0} 个模型。` : `发现失败（缓存已保留）：${res.error || '未知错误'}`, res.ok ? 'info' : 'error');
          await refreshAll(true);
        } catch (error) {
          notice(error.message, 'error');
        }
      }, 'ghost btn-sm', 'refresh') : null;

      const deleteBtn = p.source !== 'builtin' ? btn('删除', async () => {
        const ok = await confirmDialog({
          title: '删除供应商？',
          body: `将删除供应商「${p.name}」及其在本机凭据库中对应的密钥条目。已绑定实例的供应商需先解绑。`,
          confirmLabel: '确认删除',
          destructive: true
        });
        if (!ok) return;
        try {
          await api(`/agent-models/providers/${encodeURIComponent(p.id)}`, {}, 'DELETE');
          if (editingProviderId === p.id) { editingProviderId = null; providerFormDirty = false; }
          notice('供应商已删除。');
          await refreshAll(true);
        } catch (error) {
          notice(error.message, 'error');
        }
      }, 'ghost btn-sm', 'trash') : null;

      return el('div', 'record',
        el('div', 'record-head',
          el('strong', '', p.name),
          el('div', 'actions',
            el('span', 'badge', ADAPTER_LABELS[p.adapterKey] || p.adapterKey),
            el('span', 'badge ' + (p.enabled ? 'online' : ''), p.enabled ? '启用' : '停用'),
            el('span', 'badge', credLabel)
          )
        ),
        p.baseUrl ? el('small', 'muted mono', `端点：${p.baseUrl}${p.wireApi ? ' · wire_api=' + p.wireApi : ''}`) : null,
        el('small', 'muted',
          `默认模型：${p.defaultModel || '未指定'} · 缓存模型 ${p.cachedModels?.length || 0} 个 · 手动模型 ${p.models?.length || 0} 个` +
          (p.lastDiscoveryError ? ` · 上次发现异常：${p.lastDiscoveryError}` : '')),
        el('div', 'actions', editBtn, discoverBtn, deleteBtn)
      );
    });

    providersListWrap.replaceChildren(
      el('h3', '', `已登记供应商（${list.length}）`),
      ...cards
    );
  }

  function renderDiagnostics() {
    // Do not wipe the diagnostics tab while the user is actively typing a migration path
    if (diagnosticsWrap.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT') {
      return;
    }
    const pathItems = [];
    if (desktopInfo?.instances?.length) {
      for (const inst of desktopInfo.instances) {
        if (inst.configurationHome) {
          pathItems.push(el('li', '', `${inst.name} (${inst.adapterKey}) · ${inst.configurationHome}`));
        }
      }
    }

    const customRootInput = el('input', '');
    customRootInput.type = 'text';
    customRootInput.placeholder = '留空默认扫描本机历史 agent-manager 目录，也可填入自定义 cc-switch.db 所在目录';
    customRootInput.value = customMigrationRoot;
    customRootInput.oninput = () => { customMigrationRoot = customRootInput.value; };

    const previewBox = el('div', 'settings-list');
    const renderPreviewBox = () => {
      if (!migrationPreviewData) {
        previewBox.replaceChildren(el('small', 'muted', '尚未扫描历史 CC Switch 数据库。点击「扫描预览」以只读方式检查可迁移配置。'));
        return;
      }
      const p = migrationPreviewData;
      const lines = [
        el('small', 'muted', `发现数据库 ${p.sourceFiles?.length || 0} 个 · 可识别供应商 ${p.providers?.length || 0} 条 · MCP ${p.mcpServers?.length || 0} · Skills ${p.skills?.length || 0} · Prompts ${p.prompts?.length || 0}`)
      ];
      for (const d of p.diagnostics || []) {
        lines.push(el('small', 'muted', '诊断：' + d));
      }
      for (const prov of p.providers || []) {
        const tag = prov.duplicateOfId ? '（已导入·跳过）' : prov.conflictWithId ? '（同名冲突·将加后缀保留独立ID）' : '（可导入）';
        lines.push(el('small', 'muted mono',
          `• [${prov.adapterKey}] ${prov.name} ${tag} · 端点=${prov.baseUrl || '默认'} · 凭据=${prov.hasCredential ? '有' : '无'} · ${prov.enabled ? '启用' : '停用'}`));
      }
      previewBox.replaceChildren(...lines);
    };
    renderPreviewBox();

    const scanBtn = btn('扫描预览', async () => {
      try {
        const q = customRootInput.value.trim() ? '?root=' + encodeURIComponent(customRootInput.value.trim()) : '';
        migrationPreviewData = await api('/agent-models/migration/preview' + q);
        renderPreviewBox();
      } catch (error) {
        notice('扫描失败：' + error.message, 'error');
      }
    }, 'secondary btn-sm', 'search');

    const importBtn = btn('备份并安全导入', async () => {
      const ok = await confirmDialog({
        title: '从历史 CC Switch 导入配置？',
        body: '导入前会自动执行一致性备份（含 WAL），将供应商与历史 MCP/Skills/提示词元数据导入毛球原生存储（凭据按本机实际保护级别存储，第三方 MCP/Skills 默认停用不自动执行）；不会修改 ~/.codex / ~/.dsh / ~/.hermes 或删除原 CC Switch 数据，支持重复导入幂等去重。',
        confirmLabel: '开始导入'
      });
      if (!ok) return;
      try {
        const root = customRootInput.value.trim();
        const res = await api('/agent-models/migration/import', root ? { roots: [root] } : {}, 'POST');
        notice(`迁移完成：导入供应商 ${res.importedCount} 条（跳过重复 ${res.skippedDuplicates}，冲突 ${res.conflictCount}），归档 MCP ${res.importedMcpCount || 0} / Skills ${res.importedSkillCount || 0} / 提示词 ${res.importedPromptCount || 0}。`);
        migrationPreviewData = await api('/agent-models/migration/preview' + (root ? '?root=' + encodeURIComponent(root) : ''));
        renderPreviewBox();
        await refreshAll(true);
      } catch (error) {
        notice('导入失败：' + error.message, 'error');
      }
    }, 'primary btn-sm');

    const storageCap = overview.credentialStorage || { label: '本机凭据存储', description: '' };
    const legacyItems = overview.legacyImports || [];
    const localMcpTargets = (overview.instances || []).filter(i => i.nodeId === 'local' && (i.adapterKey === 'codex' || i.adapterKey === 'hermes'));
    const legacyBox = legacyItems.length
      ? el('div', 'record',
          el('strong', '', `已迁移的历史 MCP / Skills / 提示词（${legacyItems.length}，默认安全停用，可按需导出或应用）`),
          ...legacyItems.slice(0, 20).map(item => {
            const reuseActions = [];
            reuseActions.push(btn(item.kind === 'mcp' ? '导出脱敏 JSON' : '导出可复用 Markdown', async () => {
              try {
                const res = await api(`/agent-models/legacy-imports/${encodeURIComponent(item.id)}/reuse`, { action: 'export' }, 'POST');
                notice(res.message || '导出成功。');
                await refreshAll(true);
              } catch (error) {
                notice('导出失败：' + error.message, 'error');
              }
            }, 'ghost btn-sm'));
            if (item.kind === 'mcp' && localMcpTargets.length) {
              reuseActions.push(btn(`写入 ${localMcpTargets[0].instanceName}`, async () => {
                const ok = await confirmDialog({
                  title: `将历史 MCP「${item.name}」写入原生配置？`,
                  body: `仅写入脱敏后的 command/args/url 到「${localMcpTargets[0].instanceName}」，不含历史密钥。`,
                  confirmLabel: '确认写入'
                });
                if (!ok) return;
                try {
                  const res = await api(`/agent-models/legacy-imports/${encodeURIComponent(item.id)}/reuse`, {
                    action: 'apply_native',
                    targetInstanceId: localMcpTargets[0].instanceId
                  }, 'POST');
                  notice(res.message || '已写入原生配置。');
                  await refreshAll(true);
                } catch (error) {
                  notice('写入失败：' + error.message, 'error');
                }
              }, 'ghost btn-sm'));
            }
            reuseActions.push(btn(item.enabled ? '停用' : '标记可用', async () => {
              try {
                const res = await api(`/agent-models/legacy-imports/${encodeURIComponent(item.id)}/reuse`, {
                  action: item.enabled ? 'disable' : 'enable'
                }, 'POST');
                notice(res.message || '已更新状态。');
                await refreshAll(true);
              } catch (error) {
                notice('更新失败：' + error.message, 'error');
              }
            }, 'ghost btn-sm'));
            return el('div', 'row between',
              el('div', '',
                el('small', 'muted mono', `• [${item.kind}] ${item.name}（${item.status} · ${item.enabled ? '可用' : '停用'}）`),
                item.note ? el('small', 'muted', ' ' + item.note) : null
              ),
              el('div', 'actions', ...reuseActions)
            );
          })
        )
      : null;

    diagnosticsWrap.replaceChildren(
      el('div', 'record',
        el('strong', '', '运行模式、凭据保护与本机配置目录'),
        el('small', 'muted', isDesktop
          ? '桌面模式：外接 Agent 供应商、模型与推理强度已由小毛球原生托管，修改单个实例不会中断其他正在运行的 Agent。'
          : '浏览器模式：可查看并管理已接入实例的模型目录、供应商配置与历史迁移；本机进程路径与 Worktree 配置仅桌面端可用。'),
        el('small', 'muted', `凭据存储模式：${storageCap.label}${storageCap.description ? ' — ' + storageCap.description : ''}`),
        pathItems.length ? el('ul', 'muted mono agent-configuration-paths', ...pathItems) : null
      ),
      el('div', 'record',
        el('strong', '', '历史 CC Switch 数据平滑迁移（只读扫描 + 一致性备份后导入）'),
        el('small', 'muted', '自动兼容读取旧版 CC Switch（cc-switch.db）中的供应商及 MCP/Skills/提示词元数据，绝不回显明文密钥、绝不覆盖或删除原官方登录与原生目录。'),
        el('label', 'field', el('span', 'field-label', '扫描路径（可选）'), customRootInput),
        el('div', 'actions', scanBtn, importBtn),
        previewBox
      ),
      legacyBox
    );
  }

  async function refreshAll(manual = false) {
    const seq = ++reqSeq;
    try {
      const [nextOverview, nextDesktop] = await Promise.all([
        api('/agent-models/overview'),
        isDesktop ? desktop.settings().catch(() => null) : Promise.resolve(null)
      ]);
      if (seq !== reqSeq) return; // Ignore stale out-of-order response
      overview = nextOverview || { providers: [], instances: [] };
      if (nextDesktop) desktopInfo = nextDesktop;
      pollErrorText = '';
      pollDelay = 4000;
      const onlineCount = (overview.instances || []).filter(i => i.online).length;
      const totalCount = (overview.instances || []).length;
      heroBadge.className = 'badge ' + (onlineCount > 0 ? 'online' : 'brand');
      heroBadge.textContent = totalCount ? `在线 ${onlineCount}/${totalCount}` : '原生内置';
      heroStatus.textContent = '外接 Agent（Codex / DSH / Hermes）供应商、模型目录、推理强度与健康诊断均已原生集成，支持毛球对话中自主切换。';
      renderInstances();
      renderProviders();
      renderDiagnostics();
      if (manual) await refreshMonitor?.();
    } catch (error) {
      if (seq !== reqSeq) return;
      pollErrorText = error?.message || '状态刷新失败';
      pollDelay = Math.min(15000, pollDelay * 2);
      heroBadge.className = 'badge error';
      heroBadge.textContent = '刷新重试中';
      heroStatus.textContent = `状态同步暂时受阻：${pollErrorText}（${Math.round(pollDelay / 1000)} 秒后自动重试）`;
    }
  }

  ({ dialog } = displayDialog(isDesktop ? 'Agent 设置' : 'Bot 监控', [tabsBar, tabInstances, tabProviders, tabUsage, tabDiagnostics], [
    opts.promptMainBot ? btn('让小毛球排查', () => {
      document.getElementById('dialog')?.close();
      opts.promptMainBot('请用 agent_model_manage 帮我检查当前所有外接 Agent（Codex/DSH/Hermes）的供应商、模型目录、推理强度与连接状态，指出冲突并给出建议。');
    }, 'ghost btn-sm foot-spacer', 'sparkles') : null,
    isDesktop ? btn('执行实例与工作区', () => desktopSettings(onUpdated, () => agentManagement(onUpdated, onBotSettings, opts)), 'secondary', 'terminal') : null,
    btn('关闭', () => document.getElementById('dialog')?.close(), 'ghost')
  ], { wide: true }));

  const refreshMonitor = mountAgentMonitor(monitorWrap, { onBotSettings, usageContainer: usageWrap });
  await refreshAll(false);

  const schedulePoll = () => {
    if (!dialog?.open || !hero.isConnected) return;
    pollTimer = setTimeout(async () => {
      if (!dialog?.open || !hero.isConnected) return;
      await refreshAll(false);
      schedulePoll();
    }, pollDelay);
  };
  schedulePoll();

  dialog?.addEventListener('close', () => {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }, { once: true });
}
