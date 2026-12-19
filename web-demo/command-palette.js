import { $, el, getMainBot, getSubbots, getWorkBots, icon, iconBtn, isMac, notice, state, toggleTheme } from './lib.js';
import { hasDesktopSettings } from './desktop-settings.js';

export function createCommandPalette(actions) {
  const dialog = $('palette');
  let selectedIndex = 0;
  let visibleEntries = [];

  function buildEntries(query) {
    const q = query.trim().toLowerCase();
    const groups = [];
    const mainBot = getMainBot();
    const projectMap = new Map(state.projects.map(p => [p.id, p.name]));

    const mainItems = [];
    if (state.mainThread) {
      mainItems.push({
        label: '毛球 · 主会话',
        meta: '固定主控',
        symbol: 'yarn',
        keywords: '主会话 毛球 main',
        run: () => actions.openThread(state.mainThread.id)
      });
    }
    mainItems.push({
      label: '新建侧边会话',
      meta: '毛球',
      symbol: 'plus',
      keywords: '新建 侧聊 侧边会话 new side',
      run: () => actions.newThread('main')
    });
    mainItems.push({
      label: '委派任务给小毛球或 Agent',
      meta: '毛球',
      symbol: 'task',
      keywords: '委派 任务 delegate task',
      run: () => actions.delegateTask()
    });
    for (const t of state.threads.filter(t => t.instanceId === 'main' && t.id !== state.mainThread?.id)) {
      mainItems.push({
        label: t.title || '侧边会话',
        meta: projectMap.get(t.projectId) || '侧边会话',
        symbol: 'chat',
        keywords: (t.title || '') + ' ' + (projectMap.get(t.projectId) || '') + ' 侧聊',
        run: () => actions.openThread(t.id)
      });
    }
    groups.push({ title: mainBot.name || '毛球 · 主控', items: mainItems });

    const subbotItems = [
      {
        label: '新建小毛球（内部子 Bot）',
        meta: '多 Bot',
        symbol: 'plus',
        keywords: '新建 小毛球 subbot bot create',
        run: () => actions.openCreateSubbot?.()
      },
      {
        label: '小毛球管理授权',
        meta: '预授权边界',
        symbol: 'shield',
        keywords: '小毛球 授权 边界 subbot policy',
        run: () => actions.openSubbotPolicy?.()
      }
    ];
    for (const bot of getSubbots()) {
      subbotItems.push({
        label: '切换到小毛球 · ' + bot.name,
        meta: bot.subbot?.resolvedModel?.modelName || '小毛球',
        symbol: 'sparkles',
        keywords: bot.name + ' ' + bot.id + ' 小毛球 subbot',
        run: () => actions.selectBot(bot.id)
      });
    }
    groups.push({ title: '小毛球（内部子 Bot）', items: subbotItems });

    const botItems = [];
    for (const bot of getWorkBots()) {
      botItems.push({
        label: '切换到 ' + bot.name,
        meta: [bot.adapterKey, bot.online ? '在线' : '离线'].join(' · '),
        symbol: 'bot',
        keywords: bot.name + ' ' + bot.id + ' ' + bot.adapterKey + ' ' + (bot.workspaceRef || ''),
        run: () => actions.selectBot(bot.id)
      });
      if (bot.capabilities?.sessionList) {
        botItems.push({
          label: bot.name + ' · 查看原生目录',
          meta: '原生导入',
          symbol: 'folderOpen',
          keywords: bot.name + ' 原生目录 导入 native catalog',
          run: () => actions.nativeCatalog(bot)
        });
      }
      for (const t of state.threads.filter(t => t.instanceId === bot.id)) {
        botItems.push({
          label: t.title || '工作话题',
          meta: bot.name + (projectMap.get(t.projectId) ? ' · ' + projectMap.get(t.projectId) : ''),
          symbol: t.taskId ? 'task' : 'chat',
          keywords: (t.title || '') + ' ' + bot.name + ' ' + (projectMap.get(t.projectId) || ''),
          run: () => actions.openThread(t.id)
        });
      }
    }
    if (botItems.length) groups.push({ title: '工作 Bot 与会话', items: botItems });

    const homeItems = [
      {
        label: '毛球之家总览',
        meta: '项目目录',
        symbol: 'folder',
        keywords: '毛球之家 项目 总览 home',
        run: () => actions.openHome()
      },
      {
        label: '个人空间',
        meta: '收藏与记忆',
        symbol: 'sparkles',
        keywords: '个人空间 记忆 原件 personal',
        run: () => actions.openHome('personal')
      },
      ...state.projects.map(p => ({
        label: p.name,
        meta: '项目空间',
        symbol: 'layers',
        keywords: p.name + ' 项目 space',
        run: () => actions.openHome(p.id)
      }))
    ];
    groups.push({ title: '毛球之家', items: homeItems });

    const actionItems = [
      {
        label: '切换浅色 / 深色主题',
        meta: '外观',
        symbol: 'sun',
        keywords: '主题 浅色 深色 夜间 theme dark light',
        run: () => {
          toggleTheme();
          actions.updateThemeButton();
        }
      },
      {
        label: '展开 / 收起右侧上下文面板',
        meta: isMac() ? '⌘I' : 'Ctrl+I',
        symbol: 'panelRight',
        keywords: '面板 检查器 右侧 inspector',
        run: () => actions.toggleInspector()
      },
      {
        label: '工作台自检与自优化中心',
        meta: '健康诊断 / 一键优化 / 回滚',
        symbol: 'sparkles',
        keywords: '自检 优化 诊断 调优 健康 optimize diagnose self-improve',
        run: () => actions.openSelfOptimize?.()
      },
      {
        label: '对话与主聊设置',
        meta: '模型 / 权限 / 人格 / 插件',
        symbol: 'sliders',
        keywords: '设置 模型 权限 人格 插件 settings',
        run: () => actions.openChatSettings()
      },
      {
        label: '任务与计划中心',
        meta: '事项规划 / 步骤 / 交接 / 验收',
        symbol: 'task',
        keywords: '任务 计划 事项 workboard plan task',
        run: () => actions.openWorkboard?.()
      },
      {
        label: '模型资源中心',
        meta: '渠道 / 工作组合 / 能力证据 / 用量',
        symbol: 'sliders',
        keywords: '模型 资源 渠道 额度 model hub resource',
        run: () => actions.openModelHub?.()
      },
      {
        label: '插件与 Skill 扩展中心',
        meta: '默认库 / MCP / Skill / 文档工具',
        symbol: 'layers',
        keywords: '插件 skill mcp 扩展 extensions plugin catalog',
        run: () => actions.openExtensions?.()
      },
      {
        label: '打开自动化中心',
        meta: '定时计划 / 持续目标 / 提醒',
        symbol: 'clock',
        keywords: '自动化 定时 计划 目标 automation schedule goal cron',
        run: () => actions.openAutomation?.()
      },
      {
        label: '新建持续目标 (Goal)',
        meta: 'Goal / Iteration / Watch',
        symbol: 'sparkles',
        keywords: '新建 目标 迭代 监控 goal create',
        run: () => actions.createGoal?.()
      },
      {
        label: '新建自动任务计划',
        meta: '单次 / Cron / 条件 / 事件',
        symbol: 'plus',
        keywords: '新建 自动 定时 计划 cron schedule create',
        run: () => actions.createSchedule?.()
      },
      {
        label: '压缩当前会话上下文 (/compact)',
        meta: '保留原消息并归档分段',
        symbol: 'layers',
        keywords: '压缩 上下文 compact segment context',
        run: () => actions.compactCurrentThread?.()
      }
    ];
    actionItems.push({
      label: hasDesktopSettings() ? 'Agent 设置' : '工作 Bot 状态与用量',
      meta: hasDesktopSettings() ? '外接 Agent / 工作 Bot / 工作区' : '监控与用量',
      symbol: 'terminal',
      keywords: 'agent codex dsh hermes antigravity agy 反重力 worktree 连接器 供应商 MCP Skills 用量 监控',
      run: () => actions.openDesktopSettings()
    });
    groups.push({ title: '工作台命令', items: actionItems });

    if (!q) return groups;
    return groups
      .map(g => ({
        title: g.title,
        items: g.items.filter(item =>
          (item.label + ' ' + item.meta + ' ' + (item.keywords || '')).toLowerCase().includes(q)
        )
      }))
      .filter(g => g.items.length > 0);
  }

  function runAction(item) {
    dialog.close();
    Promise.resolve().then(() => item.run()).catch(e => notice(e?.message || '操作失败', 'error'));
  }

  function renderResults(input, listBox) {
    const groups = buildEntries(input.value);
    visibleEntries = [];
    listBox.replaceChildren();

    for (const group of groups) {
      listBox.append(el('div', 'palette-group', group.title));
      for (const item of group.items) {
        const index = visibleEntries.length;
        visibleEntries.push(item);
        const row = el('button', 'palette-item',
          icon(item.symbol),
          el('span', 'title', item.label),
          item.meta ? el('span', 'palette-meta', item.meta) : null
        );
        row.type = 'button';
        row.id = 'palette-opt-' + index;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.dataset.index = String(index);
        row.onclick = () => runAction(item);
        row.onmouseenter = () => {
          selectedIndex = index;
          syncSelection(listBox, input);
        };
        listBox.append(row);
      }
    }

    if (!visibleEntries.length) {
      listBox.append(el('p', 'empty', '没有匹配的会话、Bot 或命令。'));
      selectedIndex = 0;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    if (selectedIndex >= visibleEntries.length) selectedIndex = 0;
    syncSelection(listBox, input);
  }

  function syncSelection(listBox, input) {
    const buttons = listBox.querySelectorAll('.palette-item');
    let activeId = '';
    buttons.forEach(b => {
      const active = Number(b.dataset.index) === selectedIndex;
      b.dataset.selected = String(active);
      b.setAttribute('aria-selected', String(active));
      if (active) {
        activeId = b.id;
        b.scrollIntoView({ block: 'nearest' });
      }
    });
    if (input) {
      if (activeId) input.setAttribute('aria-activedescendant', activeId);
      else input.removeAttribute('aria-activedescendant');
    }
  }

  function open() {
    if (dialog.open) dialog.close();
    selectedIndex = 0;

    const searchInput = el('input', 'palette-input');
    searchInput.type = 'text';
    searchInput.placeholder = '搜索主会话、侧聊、工作 Bot、项目或命令…';
    searchInput.setAttribute('aria-label', '搜索工作台');
    searchInput.setAttribute('role', 'combobox');
    searchInput.setAttribute('aria-autocomplete', 'list');
    searchInput.setAttribute('aria-expanded', 'true');
    searchInput.setAttribute('aria-controls', 'palette-listbox');

    const closeBtn = iconBtn('关闭搜索', () => dialog.close(), 'close');
    const listBox = el('div', 'palette-list scroll-sleek');
    listBox.id = 'palette-listbox';
    listBox.setAttribute('role', 'listbox');
    listBox.setAttribute('aria-label', '搜索结果');
    const foot = el('div', 'palette-foot',
      el('span', '', el('span', 'kbd', '↑↓'), ' 选择 · ', el('span', 'kbd', 'Enter'), ' 打开'),
      el('span', '', el('span', 'kbd', 'Esc'), ' 关闭')
    );

    searchInput.oninput = () => {
      selectedIndex = 0;
      renderResults(searchInput, listBox);
    };

    searchInput.onkeydown = e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (visibleEntries.length) {
          selectedIndex = (selectedIndex + 1) % visibleEntries.length;
          syncSelection(listBox, searchInput);
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (visibleEntries.length) {
          selectedIndex = (selectedIndex - 1 + visibleEntries.length) % visibleEntries.length;
          syncSelection(listBox, searchInput);
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = visibleEntries[selectedIndex];
        if (chosen) runAction(chosen);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        dialog.close();
      }
    };

    dialog.onclick = e => {
      if (e.target === dialog) dialog.close();
    };
    dialog.replaceChildren(
      el('div', 'palette-input-wrap', icon('search'), searchInput, closeBtn),
      listBox,
      foot
    );
    renderResults(searchInput, listBox);
    dialog.showModal();
    requestAnimationFrame(() => searchInput.focus());
  }

  return { open };
}
