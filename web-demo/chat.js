import {
  $, api, at, banner, btn, confirmDialog, copyText, displayDialog,
  download, el, form, getSubbots, getWorkBots, icon, iconBtn, isSubbot, items, nativeBindingUnverified, notice, phase, phaseTone,
  resolveActiveContext, state, url
} from './lib.js';
import { renderMarkdown } from './markdown.js';
import { desktopSettings, hasDesktopSettings } from './desktop-settings.js';
import { daily, mainModels, mainPermissions, memories } from './main-settings.js';
import { openContextSettings } from './context-panel.js';
import { extensions } from './extensions.js';

import {
  atTarget, chatTarget, currentDraft, discardEmptyDraft, disposeThumbnails, draftKey, draftThumbnail, getDraftByKey,
  mountDraftThumbnails, moveDraft, revokeThumbnail, uploadedId
} from './chat-drafts.js';
import { actorLabel, commLabel, humanToolName, isVisibleMessage, referenceTypes, summarizeApprovalArgs } from './chat-messages.js';
import { attachComposerAssist } from './chat-composer-assist.js';

const expandedMessages = new Set();
const selectedMessages = new Set();
const optimisticMessages = new Map();
const bufferedPreviews = new Map();
const jobStartedAt = new Map();
let activityTimer = null;
let selectionThreadId = null;

function stopActivityTimer() {
  if (activityTimer) {
    clearInterval(activityTimer);
    activityTimer = null;
  }
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min} 分 ${rem} 秒`;
}

const instance = id => state.instances.find(i => i.id === id);
const controls = (run, payload) => api('/runs/' + url(run.id) + '/commands', payload);
const finished = run => !run || ['completed', 'failed', 'blocked', 'cancelled'].includes(run.status);
const reading = snapshot => snapshot?.run?.modelSetup && !finished(snapshot.run) && snapshot.run.status !== 'uncertain';
const modelSetupStatus = {
  queued: '等待工作区执行模型读取…',
  running: '正在读取原生模型…',
  cancelling: '正在确认是否已取消模型读取…',
  completed: '原生模型读取完成。',
  cancelled: '已取消模型读取。',
  uncertain: '原生读取结果待核对。'
};
const canRead = agent => agent?.availableActions?.includes('prepare');
const keepNative = { id: '', name: '跟随原生会话' };
const modelOptions = (snapshot, agent) => snapshot?.model?.options ?? agent?.capabilities?.models ?? [];
const modelPath = id => '/threads/' + url(id) + '/model';
const previewError = snapshot => snapshot?.model?.previewError || snapshot?.run?.modelSetupError;
function modelName(models, id, withProvider = false) {
  const label = models.find(item => item.id === id)?.label || id;
  if (id.startsWith('[')) {
    try {
      const [provider, model] = JSON.parse(id);
      if (typeof provider === 'string' && typeof model === 'string') {
        const suffix = ' · ' + provider;
        const name = label === id ? model : label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
        return withProvider ? name + suffix : name;
      }
    } catch {}
  }
  return withProvider && label !== id && models.filter(item => item.label === label).length > 1 ? label + ' · ' + id : label;
}

const choicesFor = models => [keepNative, ...models.map(m => ({ id: m.id, name: modelName(models, m.id, true) }))];
const activeForm = ui => ui.dialog.open && ui.form.parentNode === ui.dialog;

function useModelOptions(select, models) {
  const previous = select.value;
  select.replaceChildren(...choicesFor(models).map(({ id, name }) => {
    const option = el('option', '', name);
    option.value = id;
    return option;
  }));
  select.value = models.some(m => m.id === previous) ? previous : '';
  select.disabled = !models.length;
}

function modelField(ui) {
  const select = ui.controls.modelId;
  const label = select.parentElement;
  const field = el('div', 'model-field');
  const hint = el('small', 'model-hint');
  const action = el('div', 'model-actions');
  hint.id = 'model-hint';
  hint.setAttribute('aria-live', 'polite');
  select.setAttribute('aria-describedby', hint.id);
  label.before(field);
  field.append(label, hint, action);
  return { select, field, hint, action };
}

async function projectBoundInstances(projectId, cache) {
  if (!projectId) return null;
  if (!cache?.has(projectId)) {
    const req = api('/projects/' + url(projectId) + '/workspaces').then(res => new Set(items(res).map(w => w.instanceId)));
    if (cache) cache.set(projectId, req);
    try { return await req; }
    catch { cache?.delete(projectId); return null; }
  }
  try { return await cache.get(projectId); }
  catch { cache.delete(projectId); return null; }
}

function trackFold(detail, key) {
  detail.open = expandedMessages.has(key);
  detail.ontoggle = () => {
    if (detail.open) expandedMessages.add(key);
    else expandedMessages.delete(key);
  };
  return detail;
}

export const chat = actions => {
  let previewEvent = null;
  let previewTimer = null;
  let lastPreviewAt = 0;
  let forceScrollBottom = false;
  let lastContentThread = null;
  let lastContentCount = 0;
  let lastRunSig = '';
  let lastPendingSig = '';
  let lastFoldSig = '';
  let scrollListenerBound = false;

  // Purely frontend launch-time history curtain for the pinned main thread.
  // Resets on every workbench relaunch/reload without altering backend context, memory, or session state.
  const mainLaunchFold = {
    threadId: null,
    hiddenIds: new Set(),
    collapsed: false
  };

  async function rewindAndEdit(t, m, allVisible) {
    const idx = allVisible.findIndex(item => item.id === m.id);
    const later = idx >= 0 ? allVisible.slice(idx + 1) : [];
    const laterUserCount = later.filter(item => item.role === 'user' && item.kind === 'message').length;
    if (laterUserCount > 0) {
      const ok = await confirmDialog({
        title: '撤销并重新编辑',
        body: `将撤回这条消息及其后的 ${later.length} 条对话记录，并把原内容放回输入框继续编辑。确认继续吗？`,
        confirmLabel: '撤销并编辑',
        destructive: true
      });
      if (!ok) return;
    }
    const pendingJobs = (state.snapshot?.mainChat?.pending || [])
      .filter(j => ['queued', 'working', 'awaiting_approval', 'budget_paused'].includes(j.status));
    for (const job of pendingJobs) {
      await api('/chat/cancel', { messageId: job.messageId }).catch(() => {});
    }
    const res = await api('/threads/' + url(t.id) + '/lifecycle', { action: 'rewindMessage', messageId: m.id });
    for (const item of later) selectedMessages.delete(item.id);
    selectedMessages.delete(m.id);
    const d = currentDraft();
    const rewound = res.rewound || { text: m.text || '', refs: [] };
    d.text = rewound.text || m.text || '';
    d.rewindNotice = '已撤回原消息，修改后按 Enter 重新发送';
    if (Array.isArray(rewound.refs)) {
      for (const ref of rewound.refs) {
        if (ref?.type && ref.type !== 'attachment' && ref.id && !d.refs.some(r => r.id === ref.id)) {
          d.refs.push({ type: ref.type, id: ref.id, excerpt: String(ref.title || ref.text || ref.id).slice(0, 26) });
        }
      }
    }
    $('compose').dataset.key = '';
    await actions.refresh();
    drawComposer();
    const inp = $('input');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
    notice('已撤回对话，原内容已放回输入框。');
  }

  function renderPreviewNode(node, text) {
    const card = node.closest('.chat-preview-msg');
    if (!text) {
      node.replaceChildren();
      node.hidden = true;
      if (card) card.hidden = true;
      return;
    }
    node.hidden = false;
    if (card) card.hidden = false;
    node.replaceChildren(renderMarkdown(text));
  }

  function syncScrollBottomBtn(content = $('content')) {
    const btnNode = /** @type {HTMLElement | null} */ (content?.querySelector('.scroll-bottom-btn'));
    if (!btnNode) return;
    const distance = content.scrollHeight - content.clientHeight - content.scrollTop;
    btnNode.hidden = distance < 60 || content.scrollHeight <= content.clientHeight + 20;
  }

  function flushPreview() {
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    const previewEl = $('chat-preview');
    if (!previewEl) return;
    const content = $('content');
    const following = content.scrollHeight - content.clientHeight - content.scrollTop < 60;
    lastPreviewAt = Date.now();
    renderPreviewNode(previewEl, previewEvent?.text || '');
    if (following && previewEvent?.text) content.scrollTop = content.scrollHeight;
    syncScrollBottomBtn(content);
  }

  function preview(event) {
    if (!event?.threadId) return;
    if (event.text) {
      bufferedPreviews.delete(event.threadId);
      if (bufferedPreviews.size >= 16) bufferedPreviews.delete(bufferedPreviews.keys().next().value);
      bufferedPreviews.set(event.threadId, { ...event, receivedAt: Date.now() });
    } else if (bufferedPreviews.get(event.threadId)?.messageId === event.messageId) {
      bufferedPreviews.delete(event.threadId);
    }
    if (state.view !== 'chat' || event.threadId !== state.thread) return;
    const isPending = state.snapshot?.mainChat?.pending?.some(job => job.messageId === event.messageId && ['queued', 'working'].includes(job.status));
    const isSendingHere = optimisticMessages.has(draftKey());
    if (event.text && !isPending && !isSendingHere) return;
    if (!event.text && previewEvent?.messageId !== event.messageId) return;
    previewEvent = event.text ? event : null;
    if (!previewEvent) {
      flushPreview();
      return;
    }
    const elapsed = Date.now() - lastPreviewAt;
    if (lastPreviewAt === 0 || elapsed >= 40) {
      flushPreview();
    } else if (!previewTimer) {
      previewTimer = setTimeout(flushPreview, 40 - elapsed);
    }
  }

  function clearPreview() {
    previewEvent = null;
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    lastPreviewAt = 0;
    const node = $('chat-preview');
    if (node) renderPreviewNode(node, '');
  }

  function modelPicker(snapshot, agent) {
    if (!agent || agent.id === 'main' || isSubbot(agent)) return null;

    // Draft mode: allow pre-selecting from known capability models, or show actionable guidance
    if (!snapshot?.thread) {
      const models = agent.capabilities?.models || [];
      const draft = currentDraft();
      if (models.length) {
        const label = draft.modelId
          ? '首轮 · ' + modelName(models, draft.modelId)
          : '选择首轮模型';
        const button = btn('', () => {
          form('选择首轮模型', [
            { key: 'modelId', label: '首轮模型', value: draft.modelId || '', options: choicesFor(models) }
          ], '确定', ({ modelId }) => {
            if (draft.sending || draft.unknownCreate) throw Error('请先处理这条待发送消息。');
            draft.modelId = modelId || null;
            draw();
          }, { description: '将在首次发送消息创建话题时应用所选模型。' });
        }, 'secondary model-tool');
        button.append(el('span', '', label));
        button.disabled = Boolean(draft.sending || draft.unknownCreate);
        return button;
      }
      const infoBtn = btn('模型 · 原生决定', () => {
        displayDialog('模型说明', [
          el('p', 'text', agent.online
            ? `${agent.name} 当前未提前提供静态模型列表。发送首条消息建立原生会话后，可在顶栏「读取会话模型」；或通过小毛球「委派任务」在发单前预读原生模型。`
            : `${agent.name} 当前处于离线状态。节点恢复连接后，可读取或切换原生会话模型。`)
        ], [
          btn('关闭', () => $('dialog').close(), 'ghost'),
          btn('通过小毛球委派', () => { $('dialog').close(); delegate(); }, 'secondary')
        ], { compact: true });
      }, 'secondary model-tool');
      return infoBtn;
    }

    const models = modelOptions(snapshot, agent);
    const { current, selected } = snapshot.model || {};
    const title = selected
      ? '下一轮 · ' + modelName(models, selected)
      : current
        ? '模型 · ' + modelName(models, current)
        : '模型 · 跟随原生';

    if (reading(snapshot)) {
      const { run } = snapshot;
      const status = el('small', 'muted', modelSetupStatus[run.status] || modelSetupStatus.running);
      status.setAttribute('role', 'status');
      const cancel = canRead(agent) && agent.online && run.status !== 'cancelling'
        ? btn('取消读取', async () => {
          await controls(run, { kind: 'cancel' });
          await actions.refresh();
        }, 'secondary btn-sm') : null;
      return el('div', 'actions', status, cancel);
    }

    if (snapshot.run?.modelSetup && snapshot.run.status === 'uncertain') {
      const status = el('small', 'muted', modelSetupStatus.uncertain);
      status.setAttribute('role', 'status');
      return status;
    }

    if (!models.length) {
      if (!snapshot.task && agent.online && canRead(agent) && finished(snapshot.run)) {
        const retry = snapshot.run?.modelSetup && snapshot.run.status !== 'completed';
        const button = btn(retry ? '重试读取模型' : '读取会话模型', async () => {
          await api(modelPath(snapshot.thread.id), { prepare: true });
          await actions.refresh();
        }, 'secondary');
        if (retry) button.title = previewError(snapshot) || '上次未能读取原生模型';
        return button;
      }
      const status = el('small', 'muted model-caption', title);
      if (!agent.online) status.title = '节点离线，恢复连接后可读取原生模型';
      return status;
    }

    const button = btn('', () => {
      const ui = form('选择下一轮模型', [
        { key: 'modelId', label: '下一轮模型', value: selected || '', options: choicesFor(models) }
      ], '保存', async ({ modelId }) => {
        await api(modelPath(snapshot.thread.id), { modelId: modelId || null });
        await actions.refresh();
      });
      const { hint } = modelField(ui);
      hint.textContent = current
        ? '原生会话当前模型 · ' + modelName(models, current, true)
        : '原生会话尚未报告当前模型。';
    }, 'secondary model-tool');
    button.append(el('span', '', title));
    button.title = selected
      ? title + (current ? '，原生会话当前模型 · ' + modelName(models, current, true) : '')
      : current
        ? '当前模型 · ' + modelName(models, current, true)
        : title;
    button.disabled = !finished(snapshot.run);
    return button;
  }

  const projectOptions = () => [{ id: '', name: '个人话题' }, ...state.projects];

  function newThread(preset) {
    const id = preset || state.instance || 'main';
    const agent = instance(id);
    if (id !== 'main' && agent?.settings && (agent.settings.enabled === false || agent.settings.allowDirect === false)) {
      notice(agent.settings.enabled === false ? '此 Bot 已停用。' : '此 Bot 当前不允许直接聊天。', 'error');
      return;
    }
    let projectId = chatTarget()?.projectId || undefined;
    if (agent?.settings?.allowedProjects) {
      if (!projectId || !agent.settings.allowedProjects.includes(projectId)) {
        if (agent.settings.allowedProjects.length === 1) {
          projectId = agent.settings.allowedProjects[0];
        } else if (agent.settings.allowedProjects.length > 1) {
          projectId = agent.settings.allowedProjects[0];
          notice('此 Bot 仅限指定项目，已切换至其获准项目。');
        } else {
          notice('此 Bot 暂无获准项目，请先在 Bot 设置中配置项目范围。', 'error');
          return;
        }
      }
    }
    actions.openDraft(id, projectId);
  }

  async function readDraftModels(threadId, stillOpen, onStatus) {
    const path = '/threads/' + url(threadId);
    let snapshot = await api(path);
    if (!modelOptions(snapshot).length && finished(snapshot.run) && stillOpen()) {
      try { await api(modelPath(threadId), { prepare: true }); }
      catch (e) {
        snapshot = await api(path);
        if (finished(snapshot.run) && !modelOptions(snapshot).length) throw e;
      }
      snapshot = await api(path);
    }
    while (stillOpen() && reading(snapshot)) {
      onStatus(snapshot);
      await new Promise(resolve => setTimeout(resolve, 500));
      if (stillOpen()) snapshot = await api(path);
    }
    if (!stillOpen()) return snapshot;
    onStatus(snapshot);
    if (snapshot.run?.modelSetup && !['completed', 'cancelled', 'uncertain'].includes(snapshot.run.status)) {
      throw Error(previewError(snapshot) || '节点未能读取原生模型，可以重试。');
    }
    return snapshot;
  }

  function draftModels(ui, originThreadId) {
    const { controls: formControls, save } = ui;
    const { select, hint, action } = modelField(ui);
    const contexts = new Map();
    const contextKey = () => JSON.stringify([formControls.instanceId.value, formControls.projectId.value]);

    function update() {
      const agent = instance(formControls.instanceId.value);
      const key = contextKey();
      const preview = contexts.get(key);
      const models = modelOptions(preview?.snapshot, agent);
      const current = preview?.snapshot?.model?.current;
      const setup = preview?.snapshot?.run?.modelSetup ? preview.snapshot.run : null;
      useModelOptions(select, models);
      save.disabled = !!preview?.reading || setup?.status === 'uncertain';
      hint.textContent = preview?.reading
        ? modelSetupStatus[setup?.status] || '正在提交模型读取…'
        : preview?.error || (
          setup?.status === 'uncertain' || setup?.status === 'cancelled' ? modelSetupStatus[setup.status] : current
            ? '原生会话当前模型 · ' + modelName(models, current, true)
            : !agent?.online
              ? '节点离线，恢复连接后可读取原生模型。'
              : models.length
                ? '选择的模型用于任务首轮。'
                : preview?.snapshot
                  ? '原生会话没有提供可选模型。'
                  : canRead(agent)
                    ? '可以先读取原生模型，再派发任务。'
                    : '原生会话将决定首轮模型。'
        );
      action.replaceChildren();
      if (preview?.reading && setup && ['queued', 'running'].includes(setup.status) && agent?.online) {
        const cancel = btn('取消读取', async () => {
          cancel.disabled = true;
          try { await controls(setup, { kind: 'cancel' }); }
          catch (e) { if (cancel.isConnected) cancel.disabled = false; throw e; }
        }, 'secondary btn-sm');
        action.append(cancel);
      }
      if (setup?.status === 'uncertain' && agent?.online) {
        action.append(btn('查询原生回执', async () => {
          await api('/runs/' + url(setup.id) + '/recovery', { action: 'inspect' });
          notice('已请求核对，查询后可重新读取状态。');
        }, 'secondary btn-sm'));
      }
      if (!models.length && agent?.online && canRead(agent) && !preview?.reading) {
        action.append(btn(preview?.error ? '重试读取会话模型' : '读取会话模型', async () => {
          const [instanceId, projectId] = JSON.parse(key);
          const entry = contexts.get(key) || {};
          contexts.set(key, entry);
          entry.reading = true;
          entry.error = '';
          update();
          try {
            const origin = await originThreadId();
            if (!activeForm(ui)) return;
            entry.thread ??= await api('/tasks/draft', { originThreadId: origin, instanceId, projectId: projectId || undefined });
            entry.snapshot = await readDraftModels(entry.thread.id, () => activeForm(ui), snapshot => {
              const changed = entry.snapshot?.run?.id !== snapshot.run?.id || entry.snapshot?.run?.status !== snapshot.run?.status;
              entry.snapshot = snapshot;
              if (changed && activeForm(ui) && key === contextKey()) update();
            });
          } catch (e) {
            entry.error = e.message;
          } finally {
            entry.reading = false;
            if (activeForm(ui) && key === contextKey()) update();
          }
        }, 'secondary btn-sm'));
      }
    }

    for (const control of [formControls.instanceId, formControls.projectId]) {
      control.addEventListener('change', () => { select.value = ''; update(); });
    }
    update();
    return () => {
      const preview = contexts.get(contextKey());
      return preview?.snapshot && !preview.reading ? preview.thread.id : undefined;
    };
  }

  function delegate() {
    const target = chatTarget();
    if (!target) return;
    const activeSubs = getSubbots().filter(b => (b.subbot?.lifecycleState || 'active') === 'active' && b.settings?.enabled !== false && b.settings?.allowDelegate !== false);
    const workBots = getWorkBots().filter(b => b.settings?.enabled !== false && b.settings?.allowDelegate !== false);
    const contacts = [...activeSubs, ...workBots];
    if (!contacts.length) {
      notice('暂无可委派的小毛球或 Agent 毛球，请先创建或启用。', 'error');
      return;
    }
    const sourceProject = target.projectId || '';
    const unsavedOrigin = !target.id && target.instanceId === 'main' ? target.draft : null;
    let origin = target.id;
    const requestId = unsavedOrigin?.originRequestId || crypto.randomUUID();
    let submission;

    async function originThreadId() {
      if (origin) return origin;
      if (unsavedOrigin?.pendingId) return unsavedOrigin.pendingId;
      if (unsavedOrigin?.origin) return unsavedOrigin.origin;
      if (unsavedOrigin?.sending || unsavedOrigin?.unknownCreate) throw Error('请先处理这条待发送消息。');
      const creating = api('/threads', { instanceId: 'main', projectId: target.projectId || undefined, requestId })
        .then(t => {
          origin = t.id;
          if (unsavedOrigin) unsavedOrigin.pendingId = t.id;
          return t.id;
        });
      if (unsavedOrigin) {
        unsavedOrigin.origin = creating;
        unsavedOrigin.originRequestId = requestId;
      }
      try { return await creating; }
      finally { if (unsavedOrigin?.origin === creating) delete unsavedOrigin.origin; }
    }

    const ui = form('委派任务', [
      { key: 'instanceId', label: '执行者', options: contacts.map(i => ({
        id: i.id,
        name: `[${isSubbot(i) ? '小毛球' : i.adapterKey === 'model-api' ? 'API' : 'Agent'}] ${i.name}${i.online ? '' : '（离线/不可用）'}`
      })) },
      { key: 'goal', label: '任务目标', type: 'textarea', required: true },
      { key: 'constraints', label: '约束与注意事项' },
      { key: 'doneWhen', label: '交付条件' },
      { key: 'projectId', label: '所属项目', options: projectOptions(), value: sourceProject },
      { key: 'modelId', label: '任务首轮模型', options: [keepNative] }
    ], '派发任务', async data => {
      const workThreadId = preparedThread();
      const originThreadIdValue = await originThreadId();
      const payload = {
        originThreadId: originThreadIdValue,
        workThreadId,
        instanceId: data.instanceId,
        goal: data.goal,
        projectId: data.projectId || undefined,
        modelId: data.modelId || (workThreadId ? null : undefined),
        constraints: data.constraints ? [data.constraints] : [],
        doneWhen: data.doneWhen ? [data.doneWhen] : []
      };
      const signature = JSON.stringify(payload);
      if (submission?.signature !== signature) submission = { signature, id: crypto.randomUUID() };
      await api('/tasks', { ...payload, requestId: submission.id });
      await actions.load({ full: false, threadOwners: ['main', target.instanceId, data.instanceId] });
      if (atTarget(target)) {
        moveDraft(target.key, originThreadIdValue, unsavedOrigin);
        await actions.openThread(originThreadIdValue);
      } else actions.renderChrome();
    });

    if (sourceProject) ui.controls.projectId.disabled = true;
    const workspaceHint = el('small', 'muted');
    workspaceHint.hidden = true;
    ui.controls.projectId.closest('label')?.after(workspaceHint);
    const workspaceCache = new Map();
    let workspaceReq = 0;
    async function syncWorkspaceHint() {
      const req = ++workspaceReq;
      const pid = ui.controls.projectId.value;
      const iid = ui.controls.instanceId.value;
      if (!pid || !iid || iid === 'main') {
        workspaceHint.hidden = true;
        return;
      }
      const bound = await projectBoundInstances(pid, workspaceCache);
      if (req !== workspaceReq || !activeForm(ui)) return;
      if (bound && !bound.has(iid)) {
        workspaceHint.textContent = '所选工作 Bot 尚未绑定此项目工作区，派发前需在 Home 的项目「工作区设置」中绑定。';
        workspaceHint.hidden = false;
      } else {
        workspaceHint.hidden = true;
      }
    }
    ui.controls.instanceId.addEventListener('change', () => void syncWorkspaceHint());
    ui.controls.projectId.addEventListener('change', () => void syncWorkspaceHint());
    void syncWorkspaceHint();
    const preparedThread = draftModels(ui, originThreadId);
  }

  async function openTask(id) {
    const revision = state.routeRevision;
    const hash = location.hash;
    const data = await api('/tasks/' + url(id));
    if (revision === state.routeRevision && hash === location.hash) await actions.openThread(data.task.workThreadId);
  }

  async function communication(taskId) {
    const { items } = await api('/tasks/' + url(taskId) + '/communication');
    displayDialog('任务通信', items.length
      ? items.map(item => el('article', 'record',
        el('div', 'record-head',
          el('strong', '', item.communication ? commLabel(item.communication) : '历史记录'),
          el('small', 'muted', at(item.createdAt))
        ),
        el('p', 'text', item.text),
        item.communication?.replyTo ? el('small', 'muted', '回复 · ' + item.communication.replyTo) : null,
        item.refs?.length ? el('small', 'muted', '资料引用 · ' + item.refs.length) : null
      ))
      : [el('p', 'muted', '还没有任务通信。')],
    [btn('关闭', () => $('dialog').close(), 'ghost')]);
  }

  async function editPersona(back) {
    const current = await api('/chat/persona');
    const ui = form('主聊人格', [
      { key: 'text', label: current.source === 'custom' ? '当前使用自定义人格' : '当前使用默认人格', type: 'textarea', value: current.text, required: true }
    ], '保存人格', async ({ text }) => {
      await api('/chat/persona', { text });
      notice('人格将在下一轮生效。');
    }, { back });
    ui.controls.text.maxLength = 4000;
    if (current.source === 'custom') {
      ui.save.before(btn('恢复默认', async () => {
        await api('/chat/persona', { reset: true });
        ui.dialog.close();
        notice('已恢复默认人格。');
      }, 'ghost'));
    }
  }

  async function botSettings(agent, back) {
    if (!agent || agent.id === 'main') return;
    agent = instance(agent.id) || agent;
    const current = await api('/instances/' + url(agent.id) + '/settings');
    const selectedProjects = new Set(current.allowedProjects || []);
    let allProjects = current.allowedProjects == null;

    const ui = form('Bot 设置 · ' + (current.name || agent.name), [
      { key: 'name', label: '显示名称', value: current.name ?? agent.name, required: true },
      { key: 'description', label: '擅长与用途（帮助小毛球更准确地自动分派任务）', type: 'textarea', value: current.description ?? '' },
      { key: 'enabled', label: 'Bot 状态', options: [{ id: 'true', name: '启用' }, { id: 'false', name: '停用' }], value: String(current.enabled !== false) },
      { key: 'allowDirect', label: '用户可直接聊天', options: [{ id: 'true', name: '允许' }, { id: 'false', name: '禁止' }], value: String(current.allowDirect !== false), advanced: true },
      { key: 'allowDelegate', label: '小毛球可委派', options: [{ id: 'true', name: '允许' }, { id: 'false', name: '禁止' }], value: String(current.allowDelegate !== false), advanced: true }
    ], '保存设置', async values => {
      await api('/instances/' + url(agent.id) + '/settings', {
        name: values.name,
        description: values.description,
        enabled: values.enabled === 'true',
        allowDirect: values.allowDirect === 'true',
        allowDelegate: values.allowDelegate === 'true',
        allowedProjects: allProjects ? null : [...selectedProjects]
      });
      await actions.load();
      actions.renderChrome();
      await actions.refresh();
      notice('Bot 设置已保存。');
    }, {
      back,
      askBot: actions.promptMainBot ? () => actions.promptMainBot(`请帮我检查工作 Bot「${current.name || agent.name}」的用途描述、状态与协作策略，并提出优化建议。`) : null,
      askBotLabel: '让小毛球帮我配'
    });

    if (['codex', 'dsh', 'hermes', 'antigravity'].includes(agent.adapterKey)) {
      const usage = el('div', 'muted', agent.adapterKey === 'codex' ? '额度未知' : '额度见原生客户端（工作台任务用量见 Agent 设置）');
      usage.setAttribute('role', 'status');
      const read = agent.adapterKey === 'codex' && agent.online && agent.capabilities?.usage ? btn('查询原生额度', async () => {
        usage.textContent = '正在查询…';
        try {
          const data = await api('/instances/' + url(agent.id) + '/usage');
          usage.textContent = data.windows.length ? 'Codex App Server · ' + at(data.fetchedAt) : '额度未知';
          for (const window of data.windows) {
            const duration = window.durationMinutes ? window.durationMinutes + ' 分钟窗口' : '窗口长度未知';
            const reset = window.resetsAt ? '，重置 ' + at(window.resetsAt * 1000) : '';
            usage.append(el('div', '', duration + ' · 已用 ' + window.usedPercent + '%' + reset));
          }
        } catch (error) {
          usage.textContent = error?.message ? '额度读取失败：' + error.message : '额度未知';
        }
      }, 'secondary btn-sm') : null;
      ui.body.prepend(el('details', 'tech-fold',
        el('summary', '', (agent.online ? '节点在线' : '节点离线') + ' · 连接与额度详情'),
        el('div', 'record',
          agent.workspaceRef ? el('small', 'mono muted', agent.workspaceRef) : null,
          agent.lastSeen ? el('small', 'muted', '最近节点心跳 ' + at(agent.lastSeen)) : null,
          usage,
          read
        )
      ));
    }

    const all = el('input');
    all.type = 'checkbox';
    all.checked = allProjects;
    const choices = el('div', 'project-access');
    choices.append(el('label', 'check-field', all, el('span', '', '所有项目（遵循已有项目授权）')));
    const projectInputs = [];
    for (const project of state.projects) {
      const checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.value = project.id;
      checkbox.checked = selectedProjects.has(project.id);
      checkbox.addEventListener('change', () => checkbox.checked ? selectedProjects.add(project.id) : selectedProjects.delete(project.id));
      projectInputs.push(checkbox);
      choices.append(el('label', 'check-field', checkbox, el('span', '', project.name)));
    }
    all.addEventListener('change', () => {
      allProjects = all.checked;
      projectInputs.forEach(input => { input.disabled = allProjects; });
    });
    if (allProjects) projectInputs.forEach(input => { input.disabled = true; });
    ui.error.before(choices);
  }

  async function resetContext(thread) {
    const ok = await confirmDialog({
      title: '重置会话上下文',
      body: '从下一条消息开始建立新上下文？历史消息原文和已保存记忆仍可查阅。',
      confirmLabel: '确认重置'
    });
    if (!ok) return;
    await api('/threads/' + url(thread.id) + '/lifecycle', { action: 'reset' });
    await actions.refresh();
    notice('已重置本会话的模型上下文。');
  }

  async function editThreadBudget(thread, back) {
    const path = '/threads/' + url(thread.id) + '/budget';
    const { toolBudget } = await api(path);
    form('会话工具预算', [
      { key: 'softLimit', label: '起始次数（留空继承全局配置）', type: 'number', value: toolBudget?.softLimit },
      { key: 'hardLimit', label: '硬上限（留空继承全局配置）', type: 'number', value: toolBudget?.hardLimit }
    ], '保存', async ({ softLimit, hardLimit }) => {
      const overrides = {};
      if (softLimit) overrides.softLimit = Number(softLimit);
      if (hardLimit) overrides.hardLimit = Number(hardLimit);
      await api(path, { toolBudget: Object.keys(overrides).length ? overrides : null });
      notice('会话工具预算已保存。');
    }, { back });
  }

  async function markNativeInvalid(thread) {
    const ui = form('标记原生绑定失效', [
      { key: 'reason', label: '失效依据（如原生客户端已删除或路径迁移）', type: 'textarea', required: true }
    ], '标记失效', async ({ reason }) => {
      await api('/threads/' + url(thread.id) + '/lifecycle', {
        action: 'markInvalid',
        sessionId: thread.sessionId,
        reason,
        confirm: true
      });
      await actions.load();
      actions.renderChrome();
      await actions.refresh();
      notice('已标记原生绑定失效并归档旧话题。');
    }, {
      submitClass: 'destructive',
      description: '标记后将保留旧聊天记录并阻止向旧原生会话继续发送；随后可一键建立替代话题接续工作。'
    });
    return ui;
  }

  async function replaceNative(thread) {
    const origin = chatTarget();
    const created = await api('/threads/' + url(thread.id) + '/lifecycle', {
      action: 'replaceNative',
      title: (thread.title || '工作话题') + ' · 接续'
    });
    await actions.load();
    if (origin && atTarget(origin)) {
      await actions.openThread(created.id);
      notice('已建立替代话题，发送首条消息时将开启新的原生会话。');
    }
  }

  async function afterDeleteNavigate(deletedThread) {
    const nextActive = state.threads.find(t => t.instanceId === deletedThread.instanceId && t.id !== deletedThread.id);
    if (nextActive) return actions.openThread(nextActive.id);

    if (deletedThread.instanceId !== 'main') {
      const agent = instance(deletedThread.instanceId);
      const canDirect = agent && agent.settings?.enabled !== false && agent.settings?.allowDirect !== false;
      const allowedProjects = agent?.settings?.allowedProjects;
      if (canDirect && (!allowedProjects || allowedProjects.length > 0)) {
        const targetProject = allowedProjects ? allowedProjects[0] : (deletedThread.projectId || undefined);
        return actions.openDraft(deletedThread.instanceId, targetProject);
      }
      if (state.mainThread) return actions.openThread(state.mainThread.id);
    }

    if (state.mainThread) return actions.openThread(state.mainThread.id);
    return actions.openDraft('main');
  }

  function threadMenu(thread) {
    const dialog = $('dialog');
    const actionsList = [];
    const permanent = thread.kind === 'main' || thread.conversationType === 'main';
    const agent = instance(thread.instanceId);
    const backHere = () => threadMenu(thread);

    if (!permanent) {
      actionsList.push(btn('重命名会话', () => form('重命名会话', [
        { key: 'title', label: '会话名称', value: thread.title || '', required: true }
      ], '保存', async ({ title }) => {
        await api('/threads/' + url(thread.id) + '/lifecycle', { action: 'rename', title });
        await actions.load();
        actions.renderChrome();
        await actions.refresh();
      }, { back: backHere }), 'settings-row', 'edit'));
    }

    if (thread.instanceId === 'main' && thread.kind === 'side' && !thread.projectId && thread.state === 'active' && state.mainThread) {
      actionsList.push(btn('设为默认主会话', async () => {
        const origin = chatTarget();
        const previousMainId = state.mainThread.id;
        const ok = await confirmDialog({
          title: '更换固定主会话',
          body: '将「' + (thread.title || '此侧聊') + '」设为新的小毛球主会话？原主会话将保留为侧边会话。',
          confirmLabel: '确认设为主会话'
        });
        if (!ok) return;
        await api('/threads/' + url(thread.id) + '/lifecycle', {
          action: 'setMain',
          previousMainId,
          confirm: true
        });
        await actions.load();
        if (origin && atTarget(origin)) {
          await actions.openThread(thread.id);
          notice('已切换固定主会话。');
        }
      }, 'settings-row', 'yarn'));
    }

    if (!permanent) {
      actionsList.push(btn(thread.state === 'archived' ? '恢复会话' : '归档会话', async () => {
        const result = await api('/threads/' + url(thread.id) + '/lifecycle', {
          action: thread.state === 'archived' ? 'restore' : 'archive'
        });
        dialog.close();
        await actions.load();
        actions.renderChrome();
        await actions.refresh();
        notice(result.scope === 'native_pending' ? '已请求原生端操作，等待回执。' : '会话状态已更新。');
      }, 'settings-row', 'archive'));
    }

    const unverified = nativeBindingUnverified(thread, agent);
    if (thread.sessionId && !thread.nativeInvalid && !unverified && agent?.capabilities?.nativeActions?.includes('fork')) {
      actionsList.push(btn('从此会话创建原生分支', () => form('创建原生分支', [
        { key: 'title', label: '新会话名称', value: (thread.title || '会话') + ' · 分支', required: true }
      ], '创建分支', async ({ title }) => {
        const origin = chatTarget();
        const branch = await api('/threads/' + url(thread.id) + '/lifecycle', { action: 'fork', title });
        await actions.load();
        if (origin && atTarget(origin)) {
          await actions.openThread(branch.id);
          notice('原生分支创建请求已提交。');
        }
      }, { back: backHere }), 'settings-row', 'branch'));
    }

    if (thread.instanceId !== 'main' && thread.kind === 'native' && thread.sessionId && !thread.nativeInvalid && thread.state === 'active') {
      actionsList.push(btn('标记原生绑定失效', () => markNativeInvalid(thread), 'settings-row', 'warning'));
    }
    if (thread.instanceId !== 'main' && (thread.nativeInvalid || unverified)) {
      actionsList.push(btn('创建替代话题继续', () => {
        dialog.close();
        return replaceNative(thread);
      }, 'settings-row', 'branch'));
    }

    actionsList.push(btn('导出会话 JSON', async () => {
      const result = await api('/threads/' + url(thread.id) + '/export');
      const file = new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' });
      const link = el('a');
      link.href = URL.createObjectURL(file);
      link.download = (thread.title || '会话') + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, 'settings-row', 'external'));

    actionsList.push(btn('分享会话内容', () => shareThread(thread), 'settings-row', 'arrow'));

    if (thread.instanceId === 'main') {
      actionsList.push(btn('重置模型上下文', () => resetContext(thread), 'settings-row', 'refresh'));
      actionsList.push(btn('会话工具预算', () => editThreadBudget(thread, backHere), 'settings-row', 'sliders'));
    }

    if (!permanent && thread.state !== 'deleted') {
      actionsList.push(btn('移至最近删除', async () => {
        const origin = chatTarget();
        const ok = await confirmDialog({
          title: '移至最近删除',
          body: '将「' + (thread.title || '此会话') + '」移入最近删除？可随时在回收站中恢复。',
          confirmLabel: '移至最近删除',
          destructive: true
        });
        if (!ok) return;
        await api('/threads/' + url(thread.id) + '/lifecycle', { action: 'delete' });
        await actions.load();
        actions.renderChrome();
        if (origin && atTarget(origin)) {
          if (origin.id === thread.id) await afterDeleteNavigate(thread);
          notice('已移至最近删除。');
        }
      }, 'settings-row destructive-ghost', 'trash'));
    }

    displayDialog('会话操作', [el('div', 'settings-list', ...actionsList)], [
      btn('关闭', () => dialog.close(), 'ghost')
    ]);
  }

  function shareThread(thread, messageIds) {
    const targets = state.threads.filter(candidate => candidate.id !== thread.id && candidate.state === 'active');
    const agents = state.instances;
    const projectName = id => id ? state.projects.find(project => project.id === id)?.name || '其他项目' : '个人范围';

    const origin = chatTarget();
    const ui = form('分享会话', [
      {
        key: 'targetThreadId',
        label: '分享目标',
        options: [
          { id: '', name: '新建目标会话' },
          ...targets.map(target => ({
            id: target.id,
            name: (instance(target.instanceId)?.name || 'Bot') + ' · ' + (target.title || '会话') + ' · ' + projectName(target.projectId)
          }))
        ]
      },
      { key: 'instanceId', label: '新会话接收 Bot', options: agents.map(agent => ({ id: agent.id, name: agent.name })), value: agents[0]?.id || 'main' },
      { key: 'title', label: '新会话名称', value: '分享：' + (thread.title || '会话') }
    ], '预览内容', async ({ targetThreadId, instanceId, title }) => {
      const destination = targetThreadId
        ? { targetThreadId }
        : { newThread: { instanceId, title: title || '分享：' + (thread.title || '会话') } };
      const selection = messageIds?.length ? { messageIds } : {};
      const preview = await api('/threads/' + url(thread.id) + '/share', { ...destination, preview: true, ...selection });
      if (!activeForm(ui) || !origin || !atTarget(origin)) return;

      const requestId = crypto.randomUUID();
      const review = displayDialog('分享预览', [
        el('p', 'muted', preview.crossProject ? '跨项目分享 · 仅包含已授权的用户原文和附件' : '将分享 ' + (preview.items?.length || 0) + ' 条消息。'),
        ...(preview.items || []).map(item => el('article', 'record',
          el('small', 'muted', (item.role || '') + ' · ' + at(item.createdAt)),
          el('p', 'text', item.text || ''),
          item.attachments?.length ? el('small', 'muted', '附件 · ' + item.attachments.map(file => file.name).join('、')) : null
        ))
      ], [
        btn('返回', () => shareThread(thread, messageIds), 'ghost'),
        btn(preview.crossProject ? '确认跨项目分享' : '确认分享', async () => {
          if (!atTarget(origin)) return;
          await api('/threads/' + url(thread.id) + '/share', {
            ...destination,
            ...selection,
            requestId,
            ...(preview.crossProject ? { confirmCrossProject: true } : {})
          });
          if (review.dialog.contains(review.body)) review.dialog.close();
          if (atTarget(origin)) for (const id of messageIds || []) selectedMessages.delete(id);
          await actions.load();
          actions.renderChrome();
          await actions.refresh();
          if (atTarget(origin)) notice('会话内容已分享。');
        }, 'primary')
      ]);
    });
  }

  function runBox(snapshot) {
    const { task, run, review, commands = [] } = snapshot;
    if (!task && (!run || (run.modelSetup && run.status !== 'uncertain'))) return null;

    const root = el('div');
    const actionsBox = el('div', 'actions');
    if (task) actionsBox.append(btn('任务通信', () => communication(task.id), 'secondary btn-sm'));
    if (task?.brief?.coordination) {
      actionsBox.append(btn('协调设置', () => {
        const scope = task.brief.coordination;
        const modes = [{ id: 'off', name: '关闭' }, { id: 'notify', name: '仅通知' }, { id: 'assist', name: '使用项目事实答复' }];
        if (task.projectId && !scope.parentTaskId) modes.push({ id: 'handoff', name: '允许同项目转派' });
        form('任务协调', [
          { key: 'coordination', label: '协调方式', value: scope.mode, options: modes },
          ...(task.projectId && !scope.parentTaskId ? [{ key: 'targets', label: '允许转派的实例 ID，用逗号分隔', value: scope.targets.join(', ') }] : []),
          { key: 'status', label: '运行状态', value: scope.paused ? 'pause' : 'resume', options: [{ id: 'resume', name: '允许协调' }, { id: 'pause', name: '暂停协调' }] }
        ], '保存', async ({ coordination, targets, status }) => {
          await api('/tasks/' + url(task.id) + '/coordination', {
            coordination,
            handoffTargets: targets ? targets.split(',').map(id => id.trim()).filter(Boolean) : [],
            paused: status === 'pause'
          });
          await actions.refresh();
        });
      }, 'secondary btn-sm'));
    }

    const assignee = instance(snapshot.thread.instanceId);
    const criteria = task?.brief?.doneWhen;
    if (run?.status === 'completed' && Array.isArray(criteria) && criteria.length) {
      actionsBox.append(btn('核对交付', () => {
        const fields = criteria.flatMap((criterion, i) => [
          { key: 'result' + i, label: criterion, options: [{ id: '', name: '请选择核对结果' }, { id: 'yes', name: '已满足' }, { id: 'no', name: '尚缺' }], required: true },
          { key: 'detail' + i, label: '第 ' + (i + 1) + ' 项的证据或缺项', type: 'textarea', required: true }
        ]);
        form('核对交付', fields, '保存核对结果', async values => {
          const checks = criteria.map((criterion, i) => ({
            criterion,
            met: values['result' + i] === 'yes',
            evidence: values['detail' + i]
          }));
          await api('/tasks/' + url(task.id) + '/review', { runId: run.id, checks });
          await actions.refresh();
        });
      }, 'secondary btn-sm', 'task'));
    }

    if (run && !run.modelSetup && ['queued', 'running', 'waiting_input', 'uncertain'].includes(run.status) && assignee?.availableActions?.includes('cancel')) {
      actionsBox.append(btn('停止运行', async () => {
        await controls(run, { kind: 'cancel' });
        await actions.refresh();
      }, 'destructive-ghost btn-sm'));
    }

    const status = run && ['cancelling', 'waiting_input', 'uncertain'].includes(run.status) ? run.status : (task?.status || run?.status);
    const statusText = status === 'completed' && review?.status === 'completed' ? '验收通过' : phase(status);
    const detail = [run?.status === 'completed' && statusText !== '执行结束' ? '执行结束' : null, snapshot.submittedArtifacts ? '成果已提交' : null].filter(Boolean);
    const toneCls = status === 'waiting_input' || status === 'uncertain'
      ? 'tone-question'
      : ['running', 'queued', 'cancelling'].includes(status)
        ? 'tone-working'
        : ['failed', 'blocked'].includes(status)
          ? 'tone-error'
          : 'tone-success';

    const card = el('div', 'status-card ' + toneCls,
      el('div', 'status-card-head',
        el('span', 'status-card-title',
          el('i', 'dot ' + (['running', 'queued'].includes(status) ? 'working' : status === 'waiting_input' ? 'question' : status === 'completed' || status === 'verified' ? 'live' : '')),
          [...detail, statusText].join(' · ')
        ),
        actionsBox
      )
    );

    if (review) {
      card.append(el('div', 'record',
        el('strong', '', '所有者验收 · ' + at(review.at)),
        ...review.checks.map(c => el('p', 'text', (c.met ? '已满足' : '待补齐') + ' · ' + c.criterion + ' · ' + c.evidence))
      ));
    }

    if (status === 'uncertain') {
      const endpoint = '/runs/' + url(run.id) + '/recovery';
      card.append(
        el('p', 'muted', '原生运行结果待核对。放弃只解锁工作台，原生运行可能仍在执行。'),
        el('div', 'actions',
          btn('查询原生回执', async () => {
            await api(endpoint, { action: 'inspect' });
            await actions.refresh();
            notice('已请求核对，节点回执将显示在工作话题。');
          }, 'secondary btn-sm'),
          btn('放弃等待', () => form('放弃等待原运行', [
            { key: 'reason', label: '放弃原因', required: true },
            {
              key: 'confirm',
              label: '原生运行可能仍在执行',
              options: [{ id: '', name: '保留待核对' }, { id: 'yes', name: '理解风险，停止等待' }],
              required: true
            }
          ], '确认放弃', async d => {
            await api(endpoint, { action: 'abandon', acknowledge: d.confirm === 'yes', reason: d.reason });
            await actions.refresh();
          }, { submitClass: 'destructive' }), 'ghost btn-sm'),
          hasDesktopSettings() ? btn('检查连接', () => desktopSettings(actions.onSettingsChanged), 'ghost btn-sm') : null
        )
      );
    }

    const issue = commands.filter(c => c.runId === run?.id && ['failed', 'uncertain'].includes(c.status) && c.detail).at(-1);
    if (issue) card.append(el('p', 'muted', issue.detail));

    root.append(card);

    const request = run?.pendingRequest;
    if (request && run.status === 'waiting_input') {
      const options = el('div', 'actions');
      for (const opt of request.options || []) {
        const key = typeof opt === 'string' ? opt : (opt.id || opt.value || opt.optionId);
        if (!key) continue;
        options.append(btn(typeof opt === 'string' ? opt : (opt.label || opt.name || key), async () => {
          await controls(run, { kind: 'answer', nativeRequestId: request.requestId, choice: key });
          await actions.refresh();
        }, 'primary btn-sm'));
      }
      root.append(el('div', 'pending-card tone-question',
        el('div', 'status-card-title', '等待你的回应'),
        el('p', 'text', request.text || request.question || ''),
        options
      ));
    }

    for (const cmd of commands.filter(c => ['waiting', 'held'].includes(c.status))) {
      const original = cmd.payload?.inputText ?? cmd.payload?.text ?? '';
      const commandRun = { id: cmd.runId };
      const resume = cmd.status === 'held' && finished(run) ? btn('继续发送', async () => {
        const risk = run?.recovery?.action === 'abandon';
        if (risk) {
          const ok = await confirmDialog({
            title: '确认继续发送',
            body: '原生运行可能仍在后台执行，确认在当前会话继续发送挂起输入？',
            confirmLabel: '继续发送'
          });
          if (!ok) return;
        }
        await controls(commandRun, { kind: 'resume', commandId: cmd.id, acknowledge: risk });
        await actions.refresh();
      }, 'secondary btn-sm') : null;
      root.append(el('div', 'pending-card tone-working',
        el('div', 'status-card-title', phase(cmd.status)),
        el('p', 'text', original),
        el('div', 'actions',
          resume,
          btn('编辑', () => form('编辑待发输入', [
            { key: 'text', label: '内容', value: original, type: 'textarea', required: true }
          ], '保存', async ({ text }) => {
            await controls(commandRun, { kind: 'edit', commandId: cmd.id, text });
            await actions.refresh();
          }), 'ghost btn-sm'),
          btn('撤回', async () => {
            await controls(commandRun, { kind: 'withdraw', commandId: cmd.id });
            await actions.refresh();
          }, 'ghost btn-sm')
        )
      ));
    }

    return root;
  }

  function chatSettings(thread) {
    const backHere = () => chatSettings(thread);
    const askBotFor = text => actions.promptMainBot ? () => actions.promptMainBot(text) : null;
    const commonEntries = [
      ['主聊模型', 'chat', () => mainModels(actions.refresh, actions.load, backHere, { askBot: askBotFor('请帮我查看并优化当前主聊模型配置。') }), '切换或添加对话模型'],
      ['小毛球管理授权', 'shield', () => actions.openSubbotPolicy?.(backHere), '配置毛球自主创建/管理小毛球的边界与开关'],
      ['主聊人格设定', 'edit', () => editPersona(backHere), '自定义毛球语气与协作习惯'],
      ['自检与自优化中心', 'sparkles', () => actions.openSelfOptimize?.(backHere), '诊断工作台健康度与一键可回滚调优'],
      ['插件与 Skill', 'layers', () => extensions(backHere), '网页搜索、技能与业务扩展'],
      ...(thread ? [
        ['记忆候选', 'file', () => memories(tOrThreadId(thread), backHere), '审阅并保存长期记忆'],
        ['事项与提醒', 'clock', () => daily(tOrThreadId(thread), backHere), '管理待办与定时提醒']
      ] : [])
    ];
    const advancedEntries = [
      ['主聊工具权限', 'shield', () => mainPermissions(backHere, { askBot: askBotFor('请检查我当前的主聊工具权限与预算设置，告诉我哪些可以优化。') }), '目录授权、自动确认与工具预算'],
      ...(thread ? [
        ['上下文与后台记忆整理', 'layers', () => openContextSettings(tOrThreadId(thread), actions.refresh, backHere, { askBot: askBotFor('请检查当前会话的上下文压缩与后台记忆整理参数，并给出优化建议。') }), '压缩阈值、保留轮次与向量召回']
      ] : [])
    ];

    const renderRow = ([label, symbol, run, desc]) => {
      const b = btn('', run, 'settings-row', symbol);
      b.append(el('span', '', label), desc ? el('span', 'settings-desc', desc) : null);
      return b;
    };

    const assistTip = el('div', 'agent-assist-tip',
      el('div', 'agent-assist-tip-text',
        icon('sparkles'),
        el('span', '', '技术参数无需逐项摸索，可以直接告诉毛球想怎么调整。')
      ),
      actions.promptMainBot ? btn('直接交给毛球', () => {
        $('dialog').close();
        actions.promptMainBot('我想调整一下工作台设置，请你先查看当前配置，然后问我具体想改善哪里。');
      }, 'secondary btn-xs') : null
    );

    displayDialog('对话设置', [
      assistTip,
      el('div', 'settings-group-label', '常用设置'),
      el('div', 'settings-list', ...commonEntries.map(renderRow)),
      el('details', 'tech-fold',
        el('summary', '', '高级系统配置（默认托管给毛球按需调整）'),
        el('div', 'settings-list', ...advancedEntries.map(renderRow))
      )
    ], [btn('关闭', () => $('dialog').close(), 'ghost')]);
  }

  function tOrThreadId(t) {
    return typeof t === 'string' ? t : t.id;
  }

  function drawBanner(t) {
    const bar = $('status-banner');
    if (!bar) return;
    if (state.view !== 'chat') {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }

    if (t && selectedMessages.size > 0) {
      bar.hidden = false;
      bar.className = 'banner-info';
      bar.replaceChildren(
        el('div', 'banner-text', icon('check'), el('span', '', '已选择 ' + selectedMessages.size + ' 条消息用于分享')),
        el('div', 'actions',
          btn('分享所选', () => shareThread(t, [...selectedMessages]), 'primary btn-sm', 'arrow'),
          btn('取消选择', () => { selectedMessages.clear(); drawContent(); }, 'ghost btn-sm')
        )
      );
      return;
    }

    const unverified = nativeBindingUnverified(t, instance(t?.instanceId));
    if (t?.nativeInvalid || unverified) {
      bar.hidden = false;
      bar.className = 'banner-warn';
      bar.replaceChildren(
        el('div', 'banner-text', icon('warning'), el('span', '', t.nativeInvalid ? '原生会话绑定失效：' + t.nativeInvalid
          : '旧 Codex 会话的原生账号来源待核对。已收到的工作台消息仍可查看。')),
        el('div', 'actions',
          btn('创建替代话题继续', () => replaceNative(t), 'primary btn-sm', 'branch')
        )
      );
      return;
    }

    if (t?.state === 'archived') {
      bar.hidden = false;
      bar.className = '';
      bar.replaceChildren(
        el('div', 'banner-text', icon('archive'), el('span', '', t.nativeArchived ? '此会话在原生端与工作台均已归档' : '此会话已归档，恢复后可继续发送')),
        el('div', 'actions',
          btn('恢复会话', async () => {
            await api('/threads/' + url(t.id) + '/lifecycle', { action: 'restore' });
            await actions.load();
            actions.renderChrome();
            await actions.refresh();
            notice('会话已恢复。');
          }, 'secondary btn-sm', 'refresh')
        )
      );
      return;
    }

    bar.hidden = true;
    bar.className = '';
    bar.replaceChildren();
  }

  function drawWelcome(ctx, agent) {
    if (ctx.isMain) {
      const subbots = getSubbots().filter(b => (b.subbot?.lifecycleState || 'active') === 'active');
      const workBots = getWorkBots().filter(b => b.settings?.enabled !== false);
      const onlineBots = workBots.filter(b => b.online);
      const modelUnavailable = state.snapshot?.mainChat?.modelAvailable === false;
      const pulsePills = [
        state.projects.length ? el('span', 'meta-pill', `项目空间 ${state.projects.length}`) : null,
        subbots.length ? el('span', 'meta-pill', `活跃小毛球 ${subbots.length}`) : null,
        workBots.length ? el('span', 'meta-pill', `外接 Agent ${onlineBots.length}/${workBots.length} 在线`) : null
      ].filter(Boolean);

      return el('div', 'chat-start chat-start-minimal',
        banner('今天想一起', '做什么？'),
        pulsePills.length ? el('div', 'welcome-pulse', ...pulsePills) : null,
        modelUnavailable || agent?.capabilities?.error
          ? el('p', 'form-err', agent?.capabilities?.error || state.snapshot?.mainChat?.modelReason || '当前主聊模型尚未就绪，可点击左下角模型药丸切换配置。')
          : null
      );
    }

    if (ctx.isSubbot) {
      const meta = agent?.subbot || {};
      const lifecycle = meta.lifecycleState || 'active';
      const resolved = meta.resolvedModel || {};
      const modelBroken = resolved.available === false;
      const badgeTone = lifecycle === 'active' && !modelBroken ? 'online' : modelBroken ? 'error' : 'question';
      const statusLabel = lifecycle === 'archived' ? '已归档' : lifecycle === 'paused' ? '已暂停' : modelBroken ? '模型不可用' : '小毛球 · 就绪';
      return el('div', 'chat-start',
        el('div', 'bot-welcome-card',
          el('div', 'bot-welcome-head',
            el('div', 'bot-welcome-title',
              el('div', 'bot-welcome-icon', icon('sparkles')),
              el('div', '',
                el('h2', '', agent?.name || '小毛球'),
                el('small', 'muted', (meta.rolePrompt || '内部子 Bot，发送首条消息即可直接对话。').slice(0, 140))
              )
            ),
            el('span', 'badge ' + badgeTone, statusLabel)
          ),
          el('small', 'muted', `模型：${meta.modelMode === 'explicit' ? '指定模型' : '跟随主模型'} · ${resolved.modelName || '未解析'}`),
          modelBroken ? el('p', 'form-err', resolved.reason || '模型配置已失效或停用，请先切换模型。') : null,
          el('div', 'actions',
            btn('小毛球设置', () => actions.openSubbotSettings?.(agent.id), 'secondary btn-sm', 'sliders'),
            btn('工作记忆', () => actions.openSubbotMemories?.(agent.id), 'ghost btn-sm', 'file')
          )
        )
      );
    }

    const caps = agent?.capabilities || {};
    const statusLabel = agent?.settings?.enabled === false ? '已停用' : agent?.online ? '在线 · 就绪' : '离线';
    return el('div', 'chat-start',
      el('div', 'bot-welcome-card',
        el('div', 'bot-welcome-head',
          el('div', 'bot-welcome-title',
            el('div', 'bot-welcome-icon', icon('bot')),
            el('div', '',
              el('h2', '', agent?.name || '工作 Bot'),
              el('small', 'muted', agent?.settings?.description || '发送首条消息即可开始协作。')
            )
          ),
          el('span', 'badge ' + (agent?.online && agent?.settings?.enabled !== false ? 'online' : ''), statusLabel)
        ),
        el('div', 'actions',
          caps.sessionList ? btn('导入原生会话', () => actions.nativeCatalog(agent), 'secondary btn-sm', 'folderOpen') : null,
          btn('Bot 设置', () => botSettings(agent), 'ghost btn-sm', 'sliders'),
          !agent?.online && hasDesktopSettings() ? btn('检查节点连接', () => desktopSettings(actions.onSettingsChanged), 'secondary btn-sm', 'terminal') : null
        ),
        el('details', 'tech-fold',
          el('summary', '', '查看实例技术详情'),
          el('div', 'bot-meta-grid',
            el('div', 'bot-meta-cell', el('small', '', '适配器'), el('span', 'mono', agent?.adapterKey || '未知')),
            agent?.workspaceRef ? el('div', 'bot-meta-cell', el('small', '', '工作区'), el('span', 'mono', agent.workspaceRef)) : null,
            el('div', 'bot-meta-cell', el('small', '', '原生能力'), el('span', '', [
              caps.sessionList ? '目录' : null,
              caps.nativeHistory ? '历史' : null,
              caps.usage ? '额度' : null
            ].filter(Boolean).join(' · ') || '工作台会话'))
          )
        )
      ),
      agent?.capabilities?.error ? el('p', 'form-err', agent.capabilities.error) : null
    );
  }

  function drawContent(options = {}) {
    const ctx = resolveActiveContext();
    const snap = state.snapshot;
    const content = $('content');
    if (!scrollListenerBound) {
      content.addEventListener('scroll', () => syncScrollBottomBtn(content), { passive: true });
      scrollListenerBound = true;
    }
    const prev = content.scrollTop;
    const nearBottom = content.scrollHeight - content.clientHeight - prev < 60;
    const isNew = content.dataset.topic !== draftKey();
    content.dataset.topic = draftKey();

    const t = snap?.thread;
    const agent = instance(t?.instanceId || ctx.instanceId) || ctx.agent;
    if (selectionThreadId !== (t?.id ?? null)) {
      selectedMessages.clear();
      selectionThreadId = t?.id ?? null;
    }

    const crumb = $('crumb');
    if (crumb) {
      crumb.hidden = false;
      crumb.className = 'crumb' + (ctx.isMain ? ' main-crumb' : '');
      crumb.textContent = ctx.isMain ? '毛球' : ctx.isSubbot ? ('小毛球 · ' + (agent?.name || '')) : (agent?.name || 'Agent 毛球');
    }

    $('heading').textContent = t?.title || (ctx.isMain ? '新侧边会话' : ctx.isSubbot ? '新小毛球对话' : '新工作话题');
    const projectObj = (t?.projectId || (!t && state.project)) ? state.projects.find(p => p.id === (t?.projectId || state.project)) : null;
    const subbotModelBroken = ctx.isSubbot && (snap?.mainChat?.modelAvailable === false || agent?.subbot?.resolvedModel?.available === false);
    const statusHint = t?.nativeInvalid ? '原生绑定失效'
      : nativeBindingUnverified(t, agent) ? '原生账号待核对'
        : t?.nativeArchived ? '原生已归档'
          : subbotModelBroken ? ('模型不可用：' + (snap?.mainChat?.modelReason || agent?.subbot?.resolvedModel?.reason || '请检查模型设置'))
            : ctx.isSubbot && agent?.subbot?.lifecycleState && agent.subbot.lifecycleState !== 'active' ? phase(agent.subbot.lifecycleState)
              : agent && agent.id !== 'main' && !ctx.isSubbot && !agent.online ? '节点离线' : null;
    $('subhead').textContent = [
      projectObj?.name || null,
      ctx.isMain ? snap?.mainChat?.model : ctx.isSubbot ? (snap?.mainChat?.model || agent?.subbot?.resolvedModel?.modelName) : null,
      statusHint
    ].filter(Boolean).join(' · ');

    const modelBtn = modelPicker(snap, agent);
    const originBackBtn = snap?.task?.originThreadId && snap.task.originThreadId !== t?.id
      ? btn('返回原会话', () => actions.openThread(snap.task.originThreadId), 'ghost', 'chevronLeft')
      : null;
    const toolButtons = ctx.isMain
      ? [
        btn('委派任务', delegate, 'secondary', 'task'),
        btn('设置', () => chatSettings(t), 'secondary', 'sliders')
      ]
      : ctx.isSubbot
        ? [
          ...(originBackBtn ? [originBackBtn] : []),
          btn('工作记忆', () => actions.openSubbotMemories?.(agent.id), 'secondary', 'file'),
          btn('小毛球设置', () => actions.openSubbotSettings?.(agent.id), 'secondary', 'sliders')
        ]
        : [
          ...(originBackBtn ? [originBackBtn] : []),
          ...(modelBtn ? [modelBtn] : [])
        ];
    if (agent && agent.id !== 'main' && !ctx.isSubbot) {
      toolButtons.push(btn('Bot 设置', () => botSettings(agent), 'secondary', 'sliders'));
    }
    if (t) {
      toolButtons.push(btn('会话操作', () => threadMenu(t), 'ghost', 'more'));
    }
    $('tools').replaceChildren(...toolButtons);

    drawBanner(t);

    const visibleMsgs = (snap?.messages || []).filter(m => isVisibleMessage(m, t));
    if (!t?.sessionId && !visibleMsgs.length && !snap?.task && !((snap?.mainChat?.pending || []).length) && (!snap?.run || (snap.run.modelSetup && snap.run.status !== 'uncertain'))) {
      if (ctx.isMainThread && t?.id && mainLaunchFold.threadId !== t.id) {
        mainLaunchFold.threadId = t.id;
        mainLaunchFold.hiddenIds = new Set();
        mainLaunchFold.collapsed = false;
      }
      lastContentThread = null;
      lastContentCount = 0;
      lastRunSig = '';
      lastPendingSig = '';
      lastFoldSig = '';
      forceScrollBottom = false;
      content.replaceChildren(drawWelcome(ctx, agent));
      return;
    }

    if (ctx.isMainThread && t?.id && mainLaunchFold.threadId !== t.id) {
      mainLaunchFold.threadId = t.id;
      const hasBlockingPending = (snap?.mainChat?.pending || []).some(j =>
        j.proposal || ['queued', 'working', 'awaiting_approval', 'budget_paused'].includes(j.status));
      if (visibleMsgs.length > 0 && !hasBlockingPending) {
        mainLaunchFold.hiddenIds = new Set(visibleMsgs.map(m => m.id));
        mainLaunchFold.collapsed = true;
      } else {
        mainLaunchFold.hiddenIds = new Set();
        mainLaunchFold.collapsed = false;
      }
    }

    let hiddenCount = 0;
    let renderMsgs = visibleMsgs;
    let foldState = 'none';
    if (ctx.isMainThread && t?.id && mainLaunchFold.threadId === t.id && mainLaunchFold.hiddenIds.size > 0) {
      const hiddenInView = visibleMsgs.filter(m => mainLaunchFold.hiddenIds.has(m.id));
      hiddenCount = hiddenInView.length;
      if (hiddenCount > 0) {
        if (mainLaunchFold.collapsed) {
          renderMsgs = visibleMsgs.filter(m => !mainLaunchFold.hiddenIds.has(m.id));
          foldState = 'collapsed';
        } else {
          foldState = 'expanded';
        }
      } else {
        mainLaunchFold.hiddenIds = new Set();
        mainLaunchFold.collapsed = false;
      }
    }

    const msgCount = snap?.messages?.length || 0;
    const runSig = `${snap?.run?.id || ''}:${snap?.run?.status || ''}`;
    const pendingSig = (snap?.mainChat?.pending || []).map(j => `${j.messageId}:${j.status}:${j.proposal?.id || ''}`).join('|');
    const foldSig = `${foldState}:${hiddenCount}`;
    if (!options.force && !isNew && !forceScrollBottom && t?.id && t.id === lastContentThread &&
        msgCount === lastContentCount && runSig === lastRunSig && pendingSig === lastPendingSig && foldSig === lastFoldSig) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim() && content.contains(sel.anchorNode)) {
        syncScrollBottomBtn(content);
        return;
      }
    }
    lastContentThread = t?.id ?? null;
    lastContentCount = msgCount;
    lastRunSig = runSig;
    lastPendingSig = pendingSig;
    lastFoldSig = foldSig;

    const foldBar = foldState === 'collapsed'
      ? el('div', 'history-fold-bar',
        btn(`显示之前的对话（${hiddenCount}${snap?.nextBefore ? '+' : ''} 条）`, () => {
          mainLaunchFold.collapsed = false;
          forceScrollBottom = true;
          drawContent({ force: true });
        }, 'history-fold-btn', 'chevronUp')
      )
      : foldState === 'expanded'
        ? el('div', 'history-fold-bar',
          btn('收起之前的对话', () => {
            mainLaunchFold.collapsed = true;
            drawContent({ force: true });
          }, 'history-fold-btn quiet', 'chevronDown')
        )
        : null;

    const box = runBox(snap);
    const hasPendingCards = Boolean((snap?.mainChat?.pending || []).length);
    if (foldState === 'collapsed' && renderMsgs.length === 0 && !box && !hasPendingCards && !agent?.capabilities?.error) {
      forceScrollBottom = false;
      content.replaceChildren(foldBar, drawWelcome(ctx, agent));
      content.scrollTop = 0;
      return;
    }

    const stream = el('div', 'stream');
    if (foldBar) stream.append(foldBar);
    if (agent?.capabilities?.error) stream.append(el('p', 'form-err', agent.capabilities.error));
    if (box) stream.append(box);
    if (snap.nextBefore && foldState !== 'collapsed') stream.append(btn('加载更早消息', actions.loadOlder, 'secondary btn-sm'));

    for (const m of renderMsgs) {
      const comm = m.data?.communication;
      const isUser = m.role === 'user';
      const role = comm ? actorLabel(comm.sender) : m.role === 'user' ? '你' : m.role === 'assistant' ? (agent?.name || '小毛球') : ({ activity: '原生活动', artifact: '成果', input_required: '请求回应', error: '执行错误' }[m.kind] || '工作台');
      const isSelected = selectedMessages.has(m.id);
      const article = el('article', 'msg' + (m.role === 'user' ? ' user' : '') + (m.kind === 'error' ? ' msg-error' : '') + (isSelected ? ' selected' : ''));
      const meta = isUser
        ? el('div', 'msg-meta', el('small', '', at(m.createdAt)))
        : el('div', 'msg-meta', el('span', '', role), el('small', '', at(m.createdAt)));
      article.append(meta);
      const bodyHost = isUser ? el('div', 'msg-bubble') : article;
      if (isUser) article.append(bodyHost);

      if (m.text) {
        if (m.kind === 'activity') {
          bodyHost.append(el('div', 'activity text', m.text));
        } else {
          bodyHost.append(renderMarkdown(m.text));
        }
      }

      if (m.data?.webReferences?.length || m.data?.webResult) {
        const web = m.data.webResult;
        const refs = m.data.webReferences ?? web.references ?? [];
        const sources = trackFold(el('details', 'fold-card', el('summary', '', '网页来源 · ' + refs.length)), m.id + ':web');
        if (web?.query) sources.append(el('p', 'muted', web.query + ' · ' + web.provider + ' · ' + web.elapsedMs + ' ms'));
        if (web?.body) sources.append(el('p', 'text', web.body));
        for (const item of refs) {
          try {
            const target = new URL(item.url);
            if (!['https:', 'http:'].includes(target.protocol)) continue;
            const link = el('a', '', item.title || target.hostname);
            link.href = target.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            sources.append(el('p', 'muted', link, ' · ' + at(item.retrievedAt)));
          } catch {}
        }
        article.append(sources);
      }

      if (m.data?.usedMemories?.length || m.data?.recalledMaterials?.length) {
        const materials = [
          ...(m.data.usedMemories ?? []).map(item => ({ ...item, kind: 'memory' })),
          ...(m.data.recalledMaterials ?? [])
        ];
        const labels = { memory: '记忆', source: '原件', message: '历史消息', segment: '会话摘要', entry: '集合条目' };
        article.append(trackFold(el('details', 'fold-card',
          el('summary', '', '本次用了哪些资料 · ' + materials.length),
          ...materials.map(item => {
            const open = item.kind === 'memory' ? () => actions.openRecord(item.id.split('@v')[0]) :
              item.kind === 'source' ? () => actions.openSource(item.id) :
              item.threadId ? () => actions.openThread(item.threadId) : () => actions.openHome(item.projectId || 'personal');
            const scope = item.projectId ? '项目' : '个人';
            const revision = item.revision ? ' · 版本 ' + item.revision : '';
            return el('p', 'muted', scope + labels[item.kind] + revision + ' · 与本轮请求相关',
              btn(item.kind === 'memory' ? '查看当前记录或纠正' : '打开来源', open, 'ghost btn-xs'));
          })
        ), m.id + ':mem'));
      }

      const check = m.data?.deliveryCheck;
      if (check) {
        article.append(trackFold(el('details', 'fold-card',
          el('summary', '', '查看交付核对依据'),
          el('p', 'muted', '运行 ' + (check.runStatus || '无') + ' · ' + check.reportIds.length + ' 条交付回执'),
          ...check.files.map(f => el('p', 'muted', (f.status === 'readable' ? '可读 · ' : '待核对 · ') + f.path + (f.bytes !== undefined ? ' · ' + f.bytes + ' 字节' : ''))),
          ...check.materials.map(a => el('p', 'muted', (a.status === 'available' ? '可访问 · ' : '待核对 · ') + (a.title || a.id))),
          ...check.criteria.map(criterion => el('p', 'muted', '验收条件 · ' + criterion))
        ), m.id + ':delivery'));
      }

      if (m.taskId && m.taskId !== t?.taskId) {
        const task = snap.linkedTasks?.[m.taskId];
        const rawStatus = task?.status || m.data?.status;
        const status = phase(rawStatus);
        const tone = phaseTone(rawStatus);
        const assigneeName = task?.instanceId ? (instance(task.instanceId)?.name || task.instanceId) : null;
        const goalPreview = task?.goal ? String(task.goal).replace(/\s+/g, ' ').slice(0, 56) : null;
        const subLine = [assigneeName, goalPreview].filter(Boolean).join(' · ');
        const taskBtn = btn('', () => openTask(m.taskId), 'task-card', 'task');
        taskBtn.append(
          el('span', 'task-card-body',
            el('span', 'task-card-title', '查看工作话题'),
            subLine ? el('span', 'task-card-sub', subLine) : null
          ),
          status ? el('span', 'badge' + (tone ? ' ' + tone : ''), status) : null,
          icon('chevronRight')
        );
        article.append(taskBtn);
      }

      if (m.kind === 'tool' && m.data?.workThreadId) {
        article.append(btn('打开工作话题', () => actions.openThread(m.data.workThreadId), 'task-card', 'task'));
      }

      const spaceProjectId = m.data?.projectId || m.data?.result?.projectId;
      const hasSpaceRef = Boolean(spaceProjectId && (m.data?.spaceId || m.data?.result?.spaceId || m.data?.delivery));
      if (hasSpaceRef) {
        article.append(btn('打开动态空间', () => actions.openHome(spaceProjectId), 'task-card', 'folder'));
      }

      if (m.data?.communicationId && m.data?.workThreadId &&
        ['clarification_notice', 'question_notice', 'blocked_notice', 'request_notice'].includes(comm?.type)) {
        article.append(btn('回复工作 Bot', () => form('回复工作 Bot', [
          { key: 'text', label: '你的原话', type: 'textarea', required: true }
        ], '发送', async ({ text }) => {
          await api('/threads/' + url(m.data.workThreadId) + '/messages', { text, replyTo: m.data.communicationId });
          await actions.refresh();
        }), 'secondary btn-sm'));
      }

      if (m.refs?.length) {
        bodyHost.append(el('div', 'reference-list',
          ...m.refs.filter(ref => ref.type !== 'attachment').map(ref =>
            el('span', 'ref-pill', (referenceTypes[ref.type] || '引用') + ' · ' + (ref.title || ref.text || ref.id).slice(0, 70))
          )
        ));
      }

      for (const id of m.data?.attachmentIds || []) {
        bodyHost.append(btn('下载附件', () => download(id), 'secondary btn-xs', 'file'));
      }

      const isErrorOutput = m.kind === 'error' || m.kind === 'failed';
      if (m.text && (['message', 'artifact'].includes(m.kind) || isErrorOutput)) {
        const canRewind = ctx.isInternalBot && t?.state === 'active' && m.role === 'user' && m.kind === 'message';
        const canShare = ['message', 'artifact'].includes(m.kind);
        const tools = el('div', 'message-tools',
          canRewind ? btn('撤销编辑', () => rewindAndEdit(t, m, visibleMsgs), 'ghost', 'undo') : null,
          btn('复制', () => copyText(m.text, '消息内容已复制'), 'ghost'),
          btn('引用', () => {
            const d = currentDraft();
            if (!d.refs.some(r => r.id === m.id)) d.refs.push({ type: 'message', id: m.id, excerpt: m.text.slice(0, 26) });
            $('compose').dataset.key = '';
            drawComposer();
            $('input')?.focus();
          }, 'ghost'),
          canShare ? btn(isSelected ? '取消分享选中' : '选择分享', () => {
            if (selectedMessages.has(m.id)) selectedMessages.delete(m.id);
            else selectedMessages.add(m.id);
            drawContent({ force: true });
          }, 'ghost') : null,
          btn('归档到资料', () => form('保存这段原话', [
            { key: 'title', label: '资料标题', value: m.text.slice(0, 40), required: true },
            { key: 'projectId', label: '保存位置', options: [{ id: '', name: '个人资料' }, ...state.projects], value: t?.projectId || '' }
          ], '保存', async d => {
            await api('/submissions', {
              projectId: d.projectId || undefined,
              source: { title: d.title, text: m.text, author: role, platform: '小毛球 Bot 工作台', attachmentIds: m.data?.attachmentIds || [] }
            });
            notice('原话已归档。');
          }), 'ghost')
        );
        if ((ctx.isInternalBot && m.kind === 'message') || isErrorOutput) {
          tools.append(btn('删除', async () => {
            const ok = await confirmDialog({
              title: '删除消息',
              body: '确认删除这条消息？独立分享的副本仍保留。',
              confirmLabel: '删除消息',
              destructive: true
            });
            if (!ok) return;
            await api('/threads/' + url(t.id) + '/lifecycle', { action: 'deleteMessage', messageId: m.id });
            selectedMessages.delete(m.id);
            await actions.refresh();
          }, 'destructive-ghost'));
        }
        article.append(tools);
      }

      if (m.kind === 'error' && !m.data?.uncertain && m.data?.replyTo && ctx.isInternalBot && t?.state === 'active' && !(snap.mainChat?.pending || []).length) {
        const originalUserMsg = visibleMsgs.find(item => item.id === m.data.replyTo && item.role === 'user' && item.kind === 'message');
        if (originalUserMsg?.text) {
          article.append(el('div', 'actions',
            btn('重试发送', async () => {
              const hasExtra = Boolean(originalUserMsg.refs?.length || originalUserMsg.data?.attachmentIds?.length);
              if (hasExtra) {
                const d = currentDraft();
                d.text = originalUserMsg.text;
                $('compose').dataset.key = '';
                drawComposer();
                $('input')?.focus();
                notice('已将原消息放回输入框，确认附件或引用后按 Enter 重发。');
                return;
              }
              await api('/threads/' + url(t.id) + '/messages', { text: originalUserMsg.text });
              forceScrollBottom = true;
              await actions.refresh();
            }, 'secondary btn-xs')
          ));
        }
      }

      if (comm?.visibility === 'bot_internal' || m.kind === 'tool') {
        const toolSummary = m.kind === 'tool' && m.data?.tool
          ? humanToolName(m.data.tool) + (m.data.ok === false ? ' · 未完成' : m.data.started && m.data.ok === undefined ? ' · 进行中' : ' · 已完成')
          : comm ? commLabel(comm) : role;
        const detail = el('details', 'fold-card', el('summary', '', toolSummary), article);
        detail.open = expandedMessages.has(m.id);
        detail.ontoggle = () => {
          if (detail.open) expandedMessages.add(m.id);
          else expandedMessages.delete(m.id);
        };
        stream.append(detail);
      } else {
        stream.append(article);
      }
    }

    for (const job of snap.mainChat?.pending || []) {
      if (job.proposal) {
        const resolve = async (approved, extra = {}) => {
          await api('/chat/approve', { messageId: job.messageId, approvalId: job.proposal.id, approved, ...extra });
          await actions.refresh();
        };
        const { tool, arguments: args, expires, expired, reason, allowTurnScope, riskLevel } = job.proposal;
        const pluginAuthorizationRequired = tool === 'plugin_activate' ||
          tool === 'plugin_switch' && args.action === 'rollback';
        const approvePlugin = async () => {
          const state = await api('/chat/plugins');
          const plugin = state.plugins.find(item => item.id === args.id);
          const version = tool === 'plugin_switch' ? 'previous' :
            plugin?.pending?.digest === args.digest ? 'candidate' : 'current';
          const review = await api('/chat/plugins', { action: 'review', id: args.id, version });
          if (review.digest !== args.digest) throw Error('待确认版本已改变，请重新发起操作');
          const manifest = review.manifest;
          const hasCode = Boolean(manifest.entry && review.source !== 'bundled');
          const hasNetwork = manifest.capabilities.some(capability => capability.startsWith('network.'));
          const trust = el('input');
          trust.type = 'checkbox';
          const network = el('input');
          network.type = 'checkbox';
          const authorize = await new Promise(resolveAuthorization => {
            const changedFiles = review.files.map(file => el('details', 'fold-card',
              el('summary', '', file.path),
              file.before ? el('div', 'muted', el('strong', '', '之前'), el('pre', 'text', file.before)) : null,
              file.after ? el('div', '', el('strong', '', '新版本'), el('pre', 'text', file.after)) : null));
            const permissions = [
              hasCode ? el('label', 'field', trust, el('span', 'field-label', '我已审查这些文件，并授权该摘要版本在工作台宿主进程中执行代码')) : null,
              hasNetwork ? el('label', 'field', network, el('span', 'field-label', '我授权该版本使用清单声明的网络能力')) : null
            ];
            let settled = false;
            const finish = value => {
              if (settled) return;
              settled = true;
              resolveAuthorization(value);
            };
            const accept = btn('确认授权并执行', () => {
              if (hasCode && !trust.checked || hasNetwork && !network.checked) {
                notice('请分别勾选需要授予的权限');
                return;
              }
              finish({ digest: review.digest, trustCode: trust.checked, allowNetwork: network.checked });
              $('dialog').close();
            }, 'primary');
            const reject = btn('取消', () => {
              finish(null);
              $('dialog').close();
            }, 'ghost');
            const { dialog } = displayDialog('审查插件授权', [
              el('small', 'muted', manifest.name + ' · ' + manifest.version + ' · ' + review.source),
              el('p', 'text', manifest.description),
              el('p', 'muted', 'SHA-256 · ' + review.digest),
              el('p', 'muted', '声明能力 · ' + manifest.capabilities.join('、')),
              review.addedCapabilities.length ? el('p', 'muted', '相对当前版本新增 · ' + review.addedCapabilities.join('、')) : null,
              hasCode ? el('p', 'form-err', '可执行 JavaScript 运行在独立裁剪环境工作子进程中（不等同于 OS 沙箱），仍共享当前用户的本机文件与网络权限。静态检查不能证明代码安全。') : null,
              hasNetwork ? el('p', 'muted', '网络能力允许插件向其实现或配置的网络服务发送请求。') : null,
              ...permissions,
              ...changedFiles
            ], [reject, accept], { wide: true });
            dialog.addEventListener('close', () => finish(null), { once: true });
          });
          if (!authorize) return;
          await api('/chat/approve', {
            messageId: job.messageId, approvalId: job.proposal.id, approved: true,
            ...(expired ? { refresh: true } : {}),
            pluginAuthorization: authorize
          });
          await actions.refresh();
        };
        const summaryRows = summarizeApprovalArgs(args);
        const execBadge = job.proposal.executorId && job.proposal.executorId !== 'main'
          ? el('small', 'muted', '发起执行者：' + (instance(job.proposal.executorId)?.name || job.proposal.executorId))
          : null;
        const primaryLabel = expired ? '重新核对并确认' : '确认执行';
        const approveExtra = expired ? { refresh: true } : {};
        stream.append(el('article', 'pending-card tone-question',
          el('div', 'status-card-title', (expired ? '已过期待重新确认 · ' : '请确认 · ') + humanToolName(tool)),
          execBadge,
          reason ? el('p', 'muted', (riskLevel === 'high' ? '高风险 · ' : '') + reason) : null,
          summaryRows.length ? el('div', 'approval-summary', ...summaryRows.map(([k, v]) =>
            el('div', 'approval-row', el('span', 'approval-row-key', k), el('span', 'approval-row-val', v))
          )) : null,
          el('details', 'fold-card',
            el('summary', '', '查看技术参数 (' + tool + ')'),
            el('pre', 'text', JSON.stringify(args, null, 2))
          ),
          el('small', 'muted', expired ? '原确认已过期，本轮进度已保留' : '有效至 ' + at(expires)),
          el('div', 'actions',
            btn(primaryLabel, () => pluginAuthorizationRequired ? approvePlugin() : resolve(true, approveExtra), 'primary btn-sm'),
            !pluginAuthorizationRequired && allowTurnScope
              ? btn('本轮同类操作免再确认', () => resolve(true, { ...approveExtra, scope: 'turn_tool_scope' }), 'secondary btn-sm')
              : null,
            btn('拒绝本项（继续其他工作）', () => resolve(false), 'ghost btn-sm'),
            btn('拒绝并取消本轮', () => resolve(false, { cancelTurn: true }), 'destructive-ghost btn-sm')
          )
        ));
        continue;
      }
      if (job.status === 'budget_paused') {
        const budget = job.budget || {};
        const continueJob = async hardLimit => {
          await api('/chat/continue', { messageId: job.messageId, ...(hardLimit ? { hardLimit } : {}) });
          await actions.refresh();
        };
        const increase = async () => {
          const policy = await api('/chat/policy');
          const globalHardLimit = policy.toolHardLimit ?? 100;
          if (budget.hardLimit >= globalHardLimit) {
            await mainPermissions();
            notice('全局硬上限尚未高于本轮上限，请调整后继续。');
            return;
          }
          const ui = form('提高本轮工具上限', [
            { key: 'hardLimit', label: '新的本轮硬上限', type: 'number', value: Math.min(globalHardLimit, budget.hardLimit + 10), required: true }
          ], '继续', async ({ hardLimit }) => continueJob(Number(hardLimit)));
          ui.controls.hardLimit.min = String(budget.hardLimit + 1);
          ui.controls.hardLimit.max = String(globalHardLimit);
        };
        stream.append(el('div', 'pending-card tone-question',
          el('div', 'status-card-title', '本轮已暂停'),
          el('p', 'text', '工具调用 ' + budget.used + ' / ' + budget.softLimit + '，本轮硬上限 ' + budget.hardLimit + '。已完成的操作和回执已保存。'),
          el('div', 'actions', btn('继续本轮', () => continueJob(), 'primary btn-sm'), btn('调整本轮上限', increase, 'secondary btn-sm'))
        ));
        continue;
      }
      const speakerName = ctx.isMain ? '毛球' : (agent?.name || '小毛球');
      if (!jobStartedAt.has(job.messageId)) {
        const parsedStart = job.createdAt ? Date.parse(job.createdAt) : NaN;
        jobStartedAt.set(job.messageId, Number.isFinite(parsedStart) ? parsedStart : Date.now());
      }
      const startedAt = jobStartedAt.get(job.messageId);
      const elapsedNode = el('small', 'muted activity-elapsed', '已耗时 ' + formatElapsed(Date.now() - startedAt));
      elapsedNode.dataset.startedAt = String(startedAt);
      const jobToolMsgs = visibleMsgs.filter(item => item.kind === 'tool' && item.data?.replyTo === job.messageId);
      const latestToolMsg = jobToolMsgs.at(-1);
      const runningTool = latestToolMsg && latestToolMsg.data?.started && latestToolMsg.data?.ok === undefined ? latestToolMsg : null;
      const stageLabel = job.status === 'queued'
        ? '已入队，等待处理…'
        : previewEvent?.messageId === job.messageId && previewEvent?.text
          ? speakerName + ' 正在输出回复…'
          : runningTool?.data?.tool
            ? `${speakerName} 正在执行：${humanToolName(runningTool.data.tool)}（第 ${jobToolMsgs.length} 步）…`
            : jobToolMsgs.length > 0
              ? `${speakerName} 正在整理结果（已完成 ${jobToolMsgs.length} 步工具）…`
              : speakerName + ' 正在思考与执行工具…';
      stream.append(el('div', 'pending-card tone-working',
        el('div', 'status-card-head',
          el('div', 'activity-head-main',
            el('span', 'status-card-title', el('i', 'dot working'), stageLabel),
            elapsedNode
          ),
          btn('取消生成', async () => {
            await api('/chat/cancel', { messageId: job.messageId });
            await actions.refresh();
          }, 'ghost btn-sm')
        )
      ));
    }

    const activePendingIds = new Set((snap.mainChat?.pending || [])
      .filter(j => !j.proposal && ['queued', 'working'].includes(j.status))
      .map(j => j.messageId));
    for (const id of [...jobStartedAt.keys()]) {
      if (!activePendingIds.has(id)) jobStartedAt.delete(id);
    }
    if (activePendingIds.size > 0) {
      if (!activityTimer) {
        activityTimer = setInterval(() => {
          const nodes = document.querySelectorAll('#content .activity-elapsed[data-started-at]');
          if (!nodes.length) {
            stopActivityTimer();
            return;
          }
          for (const node of nodes) {
            const ts = Number(node.getAttribute('data-started-at'));
            if (Number.isFinite(ts)) node.textContent = '已耗时 ' + formatElapsed(Date.now() - ts);
          }
        }, 1000);
      }
    } else {
      stopActivityTimer();
    }

    const optimistic = optimisticMessages.get(draftKey());
    if (optimistic) {
      stream.append(el('article', 'msg user optimistic-msg',
        el('div', 'msg-meta', el('span', '', '你'), el('small', 'optimistic-tag', '正在发送…')),
        el('div', 'msg-body', el('p', 'text', optimistic.text)),
        optimistic.fileNames?.length
          ? el('div', 'chips', ...optimistic.fileNames.map(name => el('span', 'chip', name)))
          : null
      ));
    }

    if (!previewEvent && t?.id) {
      const buffered = bufferedPreviews.get(t.id);
      if (buffered && Date.now() - buffered.receivedAt < 30_000 &&
          snap.mainChat?.pending?.some(job => job.messageId === buffered.messageId && ['queued', 'working'].includes(job.status))) {
        previewEvent = buffered;
      }
    }
    const activePreview = Boolean(
      previewEvent?.threadId === t?.id &&
      snap.mainChat?.pending?.some(job => job.messageId === previewEvent?.messageId && ['queued', 'working'].includes(job.status))
    );
    if (!activePreview) {
      if (t?.id && bufferedPreviews.get(t.id)?.messageId === previewEvent?.messageId) {
        bufferedPreviews.delete(t.id);
      }
      previewEvent = null;
      if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
    }
    const previewNode = el('div', 'chat-preview-body');
    previewNode.id = 'chat-preview';
    const previewCard = el('article', 'msg chat-preview-msg',
      el('div', 'msg-meta', el('span', '', ctx.isMain ? '毛球' : (agent?.name || '小毛球')), el('small', '', '正在生成…')),
      previewNode
    );
    renderPreviewNode(previewNode, activePreview ? previewEvent.text : '');
    stream.append(previewCard);

    const scrollBtn = btn('回到底部', () => {
      content.scrollTo({ top: content.scrollHeight, behavior: 'smooth' });
    }, 'secondary btn-xs scroll-bottom-btn');
    scrollBtn.hidden = true;
    const scrollWrap = el('div', 'scroll-bottom-wrap', scrollBtn);
    stream.append(scrollWrap);

    content.replaceChildren(stream);
    const shouldScrollBottom = forceScrollBottom || nearBottom || isNew;
    forceScrollBottom = false;
    content.scrollTop = shouldScrollBottom ? content.scrollHeight : prev;
    syncScrollBottomBtn(content);
  }

  function buildScopeOptions(contact) {
    if (isSubbot(contact)) {
      const meta = contact.subbot || {};
      const opts = [];
      if (meta.personalScope) opts.push({ id: '', name: '个人范围' });
      for (const pid of (meta.projectIds || [])) {
        const p = state.projects.find(item => item.id === pid);
        if (p) opts.push({ id: p.id, name: '项目 · ' + p.name });
      }
      return opts;
    }
    const allowed = contact?.settings?.allowedProjects;
    if (Array.isArray(allowed)) {
      return allowed
        .map(pid => state.projects.find(p => p.id === pid))
        .filter(Boolean)
        .map(p => ({ id: p.id, name: '项目 · ' + p.name }));
    }
    return [{ id: '', name: '个人范围' }, ...state.projects.map(p => ({ id: p.id, name: '项目 · ' + p.name }))];
  }

  function drawComposer() {
    const target = chatTarget();
    mountDraftThumbnails(target?.draft ?? null);
    if (!target) {
      $('compose').replaceChildren();
      return;
    }
    const replaceWithoutComposer = (...children) => {
      disposeThumbnails(target.draft);
      $('compose').replaceChildren(...children);
    };
    const t = state.snapshot?.thread;
    const ctx = resolveActiveContext();
    const contact = instance(target.instanceId);
    const scopes = target.id ? [] : buildScopeOptions(contact);
    const unverified = nativeBindingUnverified(t, contact);
    const activeMainJob = ctx.isInternalBot
      ? (state.snapshot?.mainChat?.pending || []).find(j => !j.proposal && ['queued', 'working'].includes(j.status))
      : null;
    const subbotLifecycle = isSubbot(contact) ? (contact?.subbot?.lifecycleState || 'active') : null;
    const subbotModelOk = isSubbot(contact) ? (contact?.subbot?.resolvedModel?.available !== false) : true;
    const key = JSON.stringify([target.key, target.revision, t?.state, t?.nativeInvalid, unverified, contact?.settings?.enabled,
      contact?.settings?.allowDirect, subbotLifecycle, subbotModelOk, scopes, ctx.isInternalBot ? state.snapshot?.mainChat?.model : null, activeMainJob?.messageId || null, target.draft.rewindNotice || '']);
    if ($('compose').dataset.key === key && $('input')) return;

    $('compose').dataset.key = key;

    if (isSubbot(contact) && (subbotLifecycle !== 'active' || !subbotModelOk)) {
      replaceWithoutComposer(el('div', 'compose-disabled',
        el('span', '', subbotLifecycle === 'archived'
          ? '此小毛球已归档，请先恢复后再对话。'
          : subbotLifecycle === 'paused'
            ? '此小毛球已暂停，请先恢复后再对话。'
            : '此小毛球所选模型不可用：' + (contact?.subbot?.resolvedModel?.reason || '请先切换有效模型。')),
        btn('打开小毛球设置', () => actions.openSubbotSettings?.(contact.id), 'secondary btn-sm', 'sliders')
      ));
      return;
    }

    if (t?.nativeInvalid || unverified) {
      replaceWithoutComposer(el('div', 'compose-disabled',
        el('span', '', t.nativeInvalid ? '原生会话绑定已失效，请创建替代话题以继续工作。'
          : '原生账号来源待核对，可以在替代话题中继续工作。'),
        btn('创建替代话题', () => replaceNative(t), 'primary btn-sm', 'branch')
      ));
      return;
    }

    if (t?.state === 'archived') {
      replaceWithoutComposer(el('div', 'compose-disabled',
        el('span', '', '会话已归档，恢复后可继续输入。'),
        btn('恢复会话', async () => {
          await api('/threads/' + url(t.id) + '/lifecycle', { action: 'restore' });
          await actions.load();
          actions.renderChrome();
          await actions.refresh();
        }, 'secondary btn-sm', 'refresh')
      ));
      return;
    }

    if (contact && contact.id !== 'main' && contact.settings && (contact.settings.enabled === false || contact.settings.allowDirect === false)) {
      replaceWithoutComposer(el('div', 'compose-disabled',
        el('span', '', contact.settings.enabled === false ? '此 Bot 已停用，无法发送新消息。' : '此 Bot 当前不允许直接聊天。'),
        btn('打开 Bot 设置', () => botSettings(contact), 'secondary btn-sm', 'sliders')
      ));
      return;
    }

    const { draft } = target;
    let draftBar = null;
    let permitted = true;
    if (!t && state.draft) {
      const options = scopes;
      if (!options.length) {
        replaceWithoutComposer(el('div', 'compose-disabled',
          el('span', '', '此 Bot 暂无获准项目范围，请先在 Bot 设置中授权。'),
          btn('打开 Bot 设置', () => botSettings(contact), 'secondary btn-sm', 'sliders')
        ));
        return;
      }
      const scopeSelect = el('select', '', ...options.map(o => Object.assign(el('option', '', o.name), { value: o.id })));
      scopeSelect.setAttribute('aria-label', '新话题所属范围');
      permitted = options.some(o => o.id === (target.projectId || ''));
      if (!permitted) scopeSelect.prepend(Object.assign(el('option', '', '请选择获准范围'), { value: '', disabled: true }));
      scopeSelect.selectedIndex = permitted ? options.findIndex(o => o.id === (target.projectId || '')) : 0;
      scopeSelect.onchange = () => {
        if (atTarget(target)) void actions.openDraft(target.instanceId, scopeSelect.value || undefined);
      };
      draftBar = el('div', 'draft-bar',
        el('span', '', ctx.isMain ? '新侧边会话草稿 · 首次发送时创建' : (contact?.name || '工作 Bot') + ' 新话题草稿 · 首次发送时创建'),
        el('label', 'inline', el('span', '', '范围'), scopeSelect)
      );
      if (contact && contact.id !== 'main' && !isSubbot(contact) && target.projectId && permitted) {
        const hint = el('small', 'muted draft-workspace-hint');
        hint.hidden = true;
        draftBar.append(hint);
        void projectBoundInstances(target.projectId, null).then(bound => {
          if (!draftBar.isConnected || !atTarget(target)) return;
          if (bound && !bound.has(contact.id)) {
            hint.textContent = '尚未在此项目绑定工作区 · 请先到对应项目 Home 绑定后再发送';
            hint.hidden = false;
          }
        });
      }
    }

    const input = el('textarea');
    input.id = 'input';
    input.rows = 1;
    input.value = draft.text;
    input.placeholder = ctx.isMain
      ? '给毛球发消息…'
      : ctx.isSubbot
        ? '给小毛球「' + (contact?.name || '') + '」发消息…'
        : '给 ' + (contact?.name || 'Agent 毛球') + ' 下达指令或补充要求…';
    input.setAttribute('aria-label', '消息内容');

    const files = el('div', 'chips');
    const picker = el('input');
    picker.type = 'file';
    picker.multiple = true;
    picker.hidden = true;

    const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
    const renderFiles = () => files.replaceChildren(
      ...draft.refs.map((r, i) => btn('引用 · ' + r.excerpt + ' ×', () => { draft.refs.splice(i, 1); renderFiles(); }, 'chip')),
      ...draft.files.map((f, i) => {
        const chip = btn(f.name + ' ×', () => {
          draft.files.splice(i, 1);
          revokeThumbnail(draft, f);
          renderFiles();
        }, 'chip');
        if (f.type?.startsWith('image/')) {
          const thumb = el('img', 'chip-thumb');
          thumb.src = draftThumbnail(draft, f);
          thumb.alt = '';
          chip.prepend(thumb);
        }
        return chip;
      })
    );

    const addDraftFiles = incoming => {
      if (!atTarget(target) || input.readOnly) return;
      const rejected = [];
      for (const file of incoming) {
        if (file.size > MAX_UPLOAD_BYTES) rejected.push(file.name);
        else draft.files.push(file);
      }
      if (rejected.length) notice('以下文件超过 16 MB 上限，已跳过：' + rejected.join('、'), 'error');
      renderFiles();
    };

    picker.onchange = () => {
      addDraftFiles(Array.from(picker.files || []));
      picker.value = '';
    };

    function resizeInput() {
      input.style.height = 'auto';
      input.style.height = Math.min(180, input.scrollHeight) + 'px';
    }
    let assist = null;
    input.oninput = () => {
      if (!atTarget(target) || input.readOnly) return;
      draft.text = input.value;
      resizeInput();
      assist?.update();
    };
    input.onclick = () => assist?.update();
    input.onkeyup = e => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) assist?.update();
    };
    input.onpaste = event => {
      const pasted = Array.from(event.clipboardData?.files || []);
      if (pasted.length) addDraftFiles(pasted);
    };

    const feedback = el('small', 'compose-feedback');
    feedback.setAttribute('role', 'status');
    const addAttachment = iconBtn('添加附件', () => picker.click(), 'clip');
    const send = btn('', async () => {
      if (!atTarget(target) || draft.sending || !permitted) return;
      const text = input.value.trim();
      if (!text && !draft.files.length) {
        input.focus();
        return;
      }
      if (!text && draft.files.length) {
        notice('请说明希望怎样处理附件。');
        input.focus();
        return;
      }
      const run = state.snapshot?.run;
      const riskId = run?.recovery?.action === 'abandon' && !run.modelSetup ? run.id : null;
      const inputFiles = [...draft.files];
      const inputRefs = [...draft.refs];
      const refs = inputRefs.map(({ type, id }) => ({ type, id }));
      const modelId = target.instanceId === 'main' ? null : target.id ? state.snapshot.model?.selected ?? null : draft.modelId;
      const signature = JSON.stringify([text, refs, modelId]);
      let attempt = draft.attempt;
      if (!attempt || attempt.signature !== signature || attempt.files.length !== inputFiles.length ||
          !attempt.files.every((file, index) => file === inputFiles[index]) || (!attempt.submitted && attempt.riskId !== riskId)) {
        attempt = { signature, files: inputFiles, riskId, requestId: crypto.randomUUID() };
        draft.attempt = attempt;
      }
      const { requestId } = attempt;
      const pendingOrigin = draft.origin;
      const originRequestId = draft.originRequestId;
      let id = target.id || draft.pendingId;
      let creating = false;
      let created = false;
      let sent = false;
      draft.sending = true;
      delete draft.error;
      assist?.close();
      optimisticMessages.set(target.key, { text, fileNames: inputFiles.map(f => f.name), requestId });
      forceScrollBottom = true;
      updateStatus();
      drawContent();
      try {
        if (attempt.riskId && !attempt.acknowledged) {
          const ok = await confirmDialog({
            title: '确认继续发送',
            body: '原生运行可能仍在执行，确认在「' + (t.title || '原会话') + '」继续发送？',
            confirmLabel: '确认发送'
          });
          if (!ok) return;
          attempt.acknowledged = true;
        }
        const projectId = target.projectId;
        const attachmentIds = [];
        for (const file of inputFiles) attachmentIds.push(await uploadedId(file, projectId));
        if (!id && originRequestId) {
          id = pendingOrigin ? await pendingOrigin : (await api('/threads', {
            instanceId: target.instanceId, projectId: projectId || undefined, requestId: originRequestId
          })).id;
          draft.pendingId = id;
        }
        attempt.submitted = true;
        if (!id) {
          creating = true;
          const created = await api('/threads', {
            instanceId: target.instanceId, projectId: projectId || undefined, modelId: modelId || undefined,
            firstMessage: { text, refs, attachmentIds, requestId }, requestId
          });
          id = created.thread.id;
        } else {
          await api('/threads/' + url(id) + '/messages', {
            text, refs, attachmentIds, requestId,
            ...(target.instanceId !== 'main' ? { expectedModelId: modelId } : {}),
            ...(attempt.acknowledged ? { acknowledge: true, acknowledgeRunId: attempt.riskId } : {})
          });
        }
        sent = true;
        forceScrollBottom = true;
        created = !target.id;
        draft.unknownCreate = false;
        delete draft.rewindNotice;
        if (draft.text.trim() === text) draft.text = '';
        for (const file of inputFiles) revokeThumbnail(draft, file);
        draft.files = draft.files.filter(file => !inputFiles.includes(file));
        draft.refs = draft.refs.filter(ref => !inputRefs.includes(ref));
        if (draft.modelId === modelId) draft.modelId = null;
        delete draft.attempt;
        if (!discardEmptyDraft(target.key, draft) && created) draft.pendingId = id;
      } catch (error) {
        draft.unknownCreate = creating && (!error.status || error.status >= 500);
        if (error.status && error.status < 500) attempt.submitted = false;
        draft.error = (error.message || '发送失败') + (draft.unknownCreate ? '。请重试同一条消息以确认结果。' : '');
      } finally {
        draft.sending = false;
        if (!sent) optimisticMessages.delete(target.key);
        if (state.view === 'chat' && draftKey() === target.key && (sent || !input.isConnected)) {
          $('compose').dataset.key = '';
          draw();
        } else if (input.isConnected) {
          updateStatus();
          if (!sent) drawContent();
        }
      }
      if (!sent) return;
      try {
        if (created) await actions.load({ full: false, threadOwners: [target.instanceId] });
        if (!atTarget(target)) {
          optimisticMessages.delete(target.key);
          return;
        }
        optimisticMessages.delete(target.key);
        if (created) await actions.openThread(id);
        else await actions.refresh();
        if (state.view === 'chat' && state.thread === id && !$('dialog').open) $('input')?.focus({ preventScroll: true });
      } catch (error) {
        optimisticMessages.delete(target.key);
        if (atTarget(target)) {
          drawContent();
          notice('消息已发送，刷新失败：' + error.message, 'error');
        }
      }
    }, 'primary send', 'send');
    send.title = '发送';
    send.setAttribute('aria-label', '发送');

    function updateStatus() {
      input.readOnly = draft.sending || draft.unknownCreate || !permitted;
      picker.disabled = addAttachment.disabled = input.readOnly;
      files.inert = input.readOnly;
      send.disabled = Boolean(draft.sending || !permitted);
      send.setAttribute('aria-busy', String(Boolean(draft.sending)));
      feedback.textContent = draft.sending ? '正在发送…' : draft.error || '';
      feedback.hidden = !feedback.textContent;
    }

    input.onkeydown = e => {
      if (assist?.handleKeydown(e)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        send.click();
      }
    };
    renderFiles();

    const modelPill = ctx.isMain && state.snapshot?.mainChat?.model
      ? (() => {
        const b = btn('', () => actions.openMainModels?.(), 'composer-pill', 'sparkles');
        b.append(el('span', '', state.snapshot.mainChat.model));
        b.title = '切换主聊模型';
        return b;
      })()
      : null;
    const stopBtn = activeMainJob
      ? btn('停止', async () => {
        await api('/chat/cancel', { messageId: activeMainJob.messageId });
        await actions.refresh();
      }, 'stop-btn', 'stop')
      : null;

    const rewindBanner = draft.rewindNotice
      ? el('div', 'rewind-banner',
        el('span', 'rewind-banner-text', icon('undo'), el('span', '', draft.rewindNotice)),
        btn('关闭', () => {
          delete draft.rewindNotice;
          $('compose').dataset.key = '';
          drawComposer();
        }, 'ghost btn-xs')
      )
      : null;

    const quickRow = ctx.isMain && !activeMainJob
      ? el('div', 'composer-quick-row',
        btn('梳理待办与提醒', () => {
          seedDraftText('帮我梳理一下当前待办、提醒和进行中的事项，按优先级列给我。');
          input.focus();
        }, 'composer-quick-chip', 'clock'),
        btn('定时与持续目标', () => actions.openAutomation?.(), 'composer-quick-chip', 'sparkles'),
        btn('毛球之家', () => actions.openHome?.(), 'composer-quick-chip', 'folder'),
        btn('委派任务', () => actions.delegateTask?.(), 'composer-quick-chip', 'task')
      )
      : null;

    const composerInner = el('div', 'composer-inner',
      files,
      input,
      feedback,
      el('div', 'composer-bar',
        addAttachment,
        picker,
        modelPill,
        el('small', 'key-hint', 'Enter 发送 · / 指令 · @ 提及'),
        stopBtn,
        send
      )
    );
    const composerBox = el('div', 'composer',
      rewindBanner,
      draftBar,
      quickRow,
      composerInner
    );
    assist = attachComposerAssist({
      input,
      host: composerInner,
      isMain: ctx.isMain,
      actions,
      onTextChange: () => {
        draft.text = input.value;
        resizeInput();
      }
    });

    composerBox.ondragover = e => { e.preventDefault(); composerBox.classList.add('drag-over'); };
    composerBox.ondragleave = () => composerBox.classList.remove('drag-over');
    composerBox.ondrop = e => {
      e.preventDefault();
      composerBox.classList.remove('drag-over');
      const dropped = Array.from(e.dataTransfer?.files || []);
      if (dropped.length) addDraftFiles(dropped);
    };

    $('compose').replaceChildren(composerBox);
    updateStatus();
    if (draft.text) resizeInput();
  }

  function seedDraftText(text) {
    const d = currentDraft();
    d.text = text;
    const inp = $('input');
    if (inp && !inp.readOnly) {
      inp.value = text;
      inp.style.height = 'auto';
      inp.style.height = Math.min(180, inp.scrollHeight) + 'px';
    } else {
      $('compose').dataset.key = '';
      drawComposer();
    }
  }

  function draw() {
    drawComposer();
    drawContent();
  }

  return {
    draw,
    dispose: () => {
      stopActivityTimer();
      mountDraftThumbnails(null);
    },
    newThread,
    delegate,
    chatSettings,
    botSettings,
    threadMenu,
    openTask,
    editPersona,
    resetContext,
    editThreadBudget,
    replaceNative,
    markNativeInvalid,
    preview,
    clearPreview,
    seedReferences: (id, refs) => { getDraftByKey(id).refs.push(...refs); },
    seedDraftText
  };
};
