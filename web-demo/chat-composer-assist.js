import { el, getSubbots, getWorkBots, icon, state } from './lib.js';

/**
 * Detect active `/` slash command or `@` mention trigger right before the caret.
 * @param {string} value
 * @param {number} caret
 * @returns {{ trigger: '/' | '@', start: number, end: number, query: string } | null}
 */
export function detectComposerTrigger(value, caret) {
  if (typeof value !== 'string' || caret < 0) return null;
  const before = value.slice(0, caret);
  const slashMatch = /(?:^|\s)(\/[a-z0-9_-]*)$/i.exec(before);
  if (slashMatch) {
    const token = slashMatch[1];
    const start = caret - token.length;
    return { trigger: '/', start, end: caret, query: token.slice(1).toLowerCase() };
  }
  const mentionMatch = /(?:^|[^a-z0-9._+-])(@[^\s@]{0,40})$/i.exec(before);
  if (mentionMatch) {
    const token = mentionMatch[1];
    const start = caret - token.length;
    return { trigger: '@', start, end: caret, query: token.slice(1).toLowerCase() };
  }
  return null;
}

/**
 * Attach `/` slash-command and `@` mention autocomplete popover to a chat textarea.
 * @param {{
 *   input: HTMLTextAreaElement,
 *   host: HTMLElement,
 *   isMain: boolean,
 *   actions: any,
 *   onTextChange: () => void
 * }} opts
 */
export function attachComposerAssist({ input, host, isMain, actions, onTextChange }) {
  const menu = el('div', 'composer-assist');
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', '快捷指令与引用建议');
  menu.hidden = true;
  host.prepend(menu);

  /** @type {{ trigger: '/' | '@', start: number, end: number, query: string } | null} */
  let activeTrigger = null;
  /** @type {Array<{ id: string, label: string, desc: string, symbol: string, badge?: string, keywords: string, apply: () => void }>} */
  let items = [];
  let selectedIndex = 0;

  function replaceRange(replacement) {
    if (!activeTrigger) return;
    const before = input.value.slice(0, activeTrigger.start);
    const after = input.value.slice(activeTrigger.end);
    input.value = before + replacement + after;
    const pos = before.length + replacement.length;
    input.setSelectionRange(pos, pos);
    onTextChange();
    input.focus();
  }

  function close() {
    activeTrigger = null;
    items = [];
    selectedIndex = 0;
    menu.hidden = true;
    menu.replaceChildren();
    input.removeAttribute('aria-expanded');
  }

  function buildSlashItems(query) {
    const commands = [
      {
        id: 'compact',
        label: '/compact',
        desc: '压缩当前会话上下文，保留原文并归档分段',
        symbol: 'layers',
        keywords: 'compact 压缩 上下文',
        apply: () => {
          replaceRange('');
          void actions.compactCurrentThread?.();
        }
      },
      ...(isMain
        ? [
          {
            id: 'delegate',
            label: '/delegate',
            desc: '委派任务给小毛球或外接 Agent',
            symbol: 'task',
            keywords: 'delegate 委派 任务 分发',
            apply: () => {
              replaceRange('');
              actions.delegateTask?.();
            }
          },
          {
            id: 'plan',
            label: '/plan',
            desc: '打开任务与计划中心（步骤 / 交接 / 验收）',
            symbol: 'task',
            keywords: 'plan workboard 任务 计划 看板',
            apply: () => {
              replaceRange('');
              void actions.openWorkboard?.();
            }
          },
          {
            id: 'models',
            label: '/models',
            desc: '打开模型资源中心（渠道 / 路由 / 用量）',
            symbol: 'sliders',
            keywords: 'models hub 模型 资源 渠道',
            apply: () => {
              replaceRange('');
              void actions.openModelHub?.();
            }
          },
          {
            id: 'model',
            label: '/model',
            desc: '切换或配置主聊模型',
            symbol: 'sparkles',
            keywords: 'model 主聊 模型 切换',
            apply: () => {
              replaceRange('');
              actions.openMainModels?.();
            }
          },
          {
            id: 'auto',
            label: '/auto',
            desc: '打开自动化中心（定时计划 / 持续目标 / 提醒）',
            symbol: 'clock',
            keywords: 'auto automation 自动化 定时 目标',
            apply: () => {
              replaceRange('');
              actions.openAutomation?.();
            }
          },
          {
            id: 'remember',
            label: '/remember',
            desc: '让毛球记住一条长期偏好或重要事实',
            symbol: 'file',
            keywords: 'remember 记住 记忆 偏好',
            apply: () => replaceRange('请帮我记住：')
          },
          {
            id: 'new',
            label: '/new',
            desc: '新建毛球侧边会话',
            symbol: 'plus',
            keywords: 'new clear 新建 侧聊',
            apply: () => {
              replaceRange('');
              actions.newThread?.('main');
            }
          }
        ]
        : [])
    ];
    if (!query) return commands;
    return commands.filter(item => (item.label + ' ' + item.desc + ' ' + item.keywords).toLowerCase().includes(query));
  }

  function buildMentionItems(query) {
    /** @type {Array<{ id: string, label: string, desc: string, symbol: string, badge?: string, keywords: string, apply: () => void }>} */
    const entries = [];
    for (const project of state.projects || []) {
      entries.push({
        id: 'project:' + project.id,
        label: project.name,
        desc: '引用项目空间上下文',
        badge: '项目',
        symbol: 'folder',
        keywords: project.name + ' project 项目',
        apply: () => replaceRange(`@项目「${project.name}」 `)
      });
    }
    for (const bot of getSubbots()) {
      const active = (bot.subbot?.lifecycleState || 'active') === 'active';
      if (!active) continue;
      entries.push({
        id: 'subbot:' + bot.id,
        label: bot.name,
        desc: (bot.subbot?.rolePrompt || '内部小毛球').slice(0, 44),
        badge: '小毛球',
        symbol: 'sparkles',
        keywords: bot.name + ' ' + bot.id + ' subbot 小毛球',
        apply: () => replaceRange(`@小毛球「${bot.name}」 `)
      });
    }
    for (const bot of getWorkBots()) {
      if (bot.settings?.enabled === false) continue;
      entries.push({
        id: 'agent:' + bot.id,
        label: bot.name,
        desc: (bot.adapterKey || 'Agent') + (bot.online ? ' · 在线' : ' · 离线'),
        badge: 'Agent',
        symbol: 'bot',
        keywords: bot.name + ' ' + bot.id + ' ' + (bot.adapterKey || '') + ' agent',
        apply: () => replaceRange(`@Agent「${bot.name}」 `)
      });
    }
    if (!query) return entries.slice(0, 8);
    return entries.filter(item => (item.label + ' ' + item.desc + ' ' + item.keywords).toLowerCase().includes(query)).slice(0, 8);
  }

  function render() {
    if (!activeTrigger || !items.length) {
      close();
      return;
    }
    if (selectedIndex >= items.length) selectedIndex = 0;
    if (selectedIndex < 0) selectedIndex = items.length - 1;
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    const headText = activeTrigger.trigger === '/' ? '快捷指令（↑↓ 选择 · Enter / Tab 确认）' : '提及项目 / 小毛球 / Agent';
    menu.replaceChildren(
      el('div', 'composer-assist-head', headText),
      ...items.map((item, idx) => {
        const option = el('button', 'composer-assist-item' + (idx === selectedIndex ? ' active' : ''),
          icon(item.symbol),
          el('span', 'composer-assist-main',
            el('strong', '', item.label),
            el('small', 'muted', item.desc)
          ),
          item.badge ? el('span', 'badge', item.badge) : null
        );
        option.type = 'button';
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(idx === selectedIndex));
        option.onmousedown = e => {
          e.preventDefault();
          const fn = item.apply;
          fn();
          close();
        };
        return option;
      })
    );
  }

  function update() {
    if (input.readOnly || input.disabled) {
      close();
      return;
    }
    const caret = input.selectionStart ?? input.value.length;
    const trigger = detectComposerTrigger(input.value, caret);
    if (!trigger) {
      close();
      return;
    }
    activeTrigger = trigger;
    items = trigger.trigger === '/' ? buildSlashItems(trigger.query) : buildMentionItems(trigger.query);
    selectedIndex = 0;
    render();
  }

  /**
   * Handle navigation/confirm keys when autocomplete menu is visible.
   * @param {KeyboardEvent} e
   * @returns {boolean}
   */
  function handleKeydown(e) {
    if (menu.hidden || !items.length) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIndex = (selectedIndex + 1) % items.length;
      render();
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIndex = (selectedIndex - 1 + items.length) % items.length;
      render();
      return true;
    }
    if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) || e.key === 'Tab') {
      e.preventDefault();
      const picked = items[selectedIndex];
      picked?.apply();
      close();
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return true;
    }
    return false;
  }

  input.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== input) close();
    }, 120);
  });

  return { update, handleKeydown, close };
}
