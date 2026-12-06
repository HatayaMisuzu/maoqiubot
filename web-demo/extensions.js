import { $, api, btn, confirmDialog, displayDialog, el, form, notice } from './lib.js';
import { addMcp, mcpCard } from './mcp-extensions.js';

const plug = body => api('/chat/plugins', body);

export async function extensions(back, expectedView = $('dialog').firstElementChild) {
  const dialog = $('dialog');
  const wasOpen = dialog.open;
  if (dialog.firstElementChild !== expectedView) return;
  const state = await plug();
  // A completed operation must not replace a view opened while its refresh was pending.
  if (dialog.firstElementChild !== expectedView || dialog.open !== wasOpen) return;
  const summary = state.summary;
  const runtimeLabel = p => {
    if (p.runtimeState === 'running') return p.workerActive ? '运行中（独立进程）' : '运行中';
    if (p.runtimeState === 'idle') return '已启用 · 按需休眠';
    if (p.runtimeState === 'starting') return '启动中';
    if (p.runtimeState === 'error') return '故障';
    if (p.runtimeState === 'disabled') return '已停用';
    return p.loaded ? '已加载' : p.enabled ? '待唤醒' : '已停用';
  };
  const body = [
    summary ? el('div', 'kpi-strip',
      el('div', 'kpi-card', el('small', '', '已安装'), el('strong', '', String(summary.totalPlugins))),
      el('div', 'kpi-card', el('small', '', '已启用'), el('strong', '', String(summary.enabledPlugins))),
      el('div', 'kpi-card', el('small', '', '活跃进程 / 休眠'), el('strong', '', `${summary.runningWorkers} / ${summary.idlePlugins}`)),
      el('div', 'kpi-card', el('small', '', '已注册工具'), el('strong', '', String(summary.totalRegisteredTools)))
    ) : null,
    el('div', 'dialog-toolbar',
      btn('导入目录或 ZIP', () => importLocal(back), 'secondary btn-xs', 'folderOpen'),
      btn('导入固定 Git 提交', () => importGit(back), 'secondary btn-xs', 'branch'),
      btn('添加声明式 API', () => apiTool(back), 'secondary btn-xs', 'globe'),
      !state.safe ? btn('添加 MCP 服务', () => addMcp(() => extensions(back)), 'secondary btn-xs', 'plus') : null,
      btn('本机文档工具', () => documentTools(() => extensions(back)), 'secondary btn-xs', 'file')
    ),
    summary?.webDiagnostics && !summary.webDiagnostics.searchReady && summary.webDiagnostics.searchBlockedReason
      ? el('div', 'info-callout', '联网搜索提示：' + summary.webDiagnostics.searchBlockedReason)
      : null,
    state.safe ? el('div', 'info-callout', '安全模式已暂停外部扩展。') : null,
    state.configurationError ? el('p', 'form-err', state.configurationError) : null,
    ...(state.mcpServers || []).map(server => mcpCard(server, () => extensions(back), state.safe)),
    ...state.plugins.filter(p => !p.mcp).map(p => {
      const current = p.current;
      const pending = p.pending;
      const manifest = current?.manifest || pending?.manifest;
      const types = [
        manifest?.entry ? '可执行 JavaScript 扩展' : null,
        manifest?.controlledBackend ? '受控本机后端' : null,
        manifest?.hostFeature ? '工作台内置功能' : null,
        manifest?.httpTools?.length ? '声明式 API 工具' : null,
        manifest?.skills?.length ? 'Skill 文档' : null
      ].filter(Boolean);
      const metricNote = p.metrics && (p.metrics.startCount || p.metrics.invokeCount)
        ? `启动 ${p.metrics.startCount} 次 · 调用 ${p.metrics.invokeCount} 次${p.metrics.failCount ? ` · 失败 ${p.metrics.failCount}` : ''}${p.residentReason ? ` · 常驻原因：${p.residentReason}` : ''}`
        : (p.residentReason ? `常驻原因：${p.residentReason}` : '');
      return el('article', 'record',
        el('div', 'record-head',
          el('strong', '', current?.manifest.name || pending?.manifest.name || p.id),
          el('span', 'badge ' + (p.runtimeState === 'running' || p.runtimeState === 'idle' || p.loaded ? 'online' : ''), runtimeLabel(p))
        ),
        el('small', 'muted', [...types, current?.manifest.version, current?.source, current?.projectId].filter(Boolean).join(' · ')),
        metricNote ? el('small', 'muted', metricNote) : null,
        pending ? el('small', 'muted', '待审查 ' + pending.manifest.version) : null,
        p.error ? el('p', 'form-err', p.error) : null,
        p.restartRequired ? el('small', 'muted', '外部代码的进程级效果须重启工作台清理。') : null,
        ...[['工具', p.tools], ['Skill', p.skills], ['模型', p.providers], ['事件', p.events]]
          .filter(([, v]) => v.length)
          .map(([label, v]) => el('small', 'muted', label + ' · ' + v.join('、'))),
        el('div', 'actions',
          pending ? btn('审查并启用', () => review(p, 'candidate', true, back), 'primary btn-xs')
            : !p.loaded && current ? btn('审查并启用', () => review(p, 'current', true, back), 'secondary btn-xs') : null,
          current ? btn('查看包内容', () => review(p, 'current', false, back), 'ghost btn-xs') : null,
          current?.manifest.configSchema ? btn('配置', () => configure(p, back), 'secondary btn-xs') : null,
          p.testAvailable ? btn('测试连接', () => testPlugin(p, back), 'secondary btn-xs') : null,
          p.enabled ? btn('停用', async () => {
            const view = dialog.firstElementChild;
            await plug({ action: 'disable', id: p.id });
            await extensions(back, view);
          }, 'ghost btn-xs') : null,
          p.previous ? btn('审查回滚', () => review(p, 'previous', true, back), 'ghost btn-xs') : null,
          current?.source !== 'bundled' && pending?.source !== 'bundled' ? btn('卸载', async () => {
            const ok = await confirmDialog({
              title: '卸载扩展',
              body: '卸载「' + p.id + '」的安装版本和草稿？',
              confirmLabel: '确认卸载',
              destructive: true
            });
            if (!ok) { await extensions(back); return; }
            await plug({ action: 'uninstall', id: p.id });
            await extensions(back);
          }, 'destructive-ghost btn-xs') : null
        )
      );
    })
  ];

  displayDialog('插件与 Skill', [
    el('div', 'info-callout', 'Skill 是供模型读取的文档；声明式 API 按固定参数请求配置的服务；非内置可执行扩展在独立工作子进程中运行（提供崩溃隔离，不等同于 OS 沙箱），请仅启用已审查摘要的可信扩展。'),
    ...body
  ], [
    btn('默认可选插件库', () => catalogLibrary(back), 'primary', 'layers'),
    btn('关闭', () => $('dialog').close(), 'ghost')
  ], { back, wide: true });
}

async function catalogLibrary(back) {
  const catalog = await api('/chat/plugins/catalog');
  const choices = catalog.packages.map(pkg => {
    const selected = el('input');
    selected.type = 'checkbox';
    selected.checked = !pkg.installed && !pkg.pendingDigest;
    return { pkg, selected };
  });
  displayDialog('默认可选插件库', [
    el('p', 'muted', '随本发行版离线提供。选择安装会生成待审版本；安装、启用、代码信任、网络授权及账户/系统依赖分别管理。已安装版本、停用选择和其他待审草稿均会保留。'),
    ...choices.map(({ pkg, selected }) => el('article', 'record',
      el('label', 'field', selected, el('strong', '', pkg.manifest.name + ' ' + pkg.manifest.version)),
      el('p', '', pkg.manifest.description),
      el('small', 'muted', pkg.batch + ' · SDK ' + pkg.manifest.hostApi + ' · ' + pkg.runtimeState + (pkg.updateAvailable ? ' · 有随包更新' : '')),
      el('small', 'muted', '内容 SHA-256 · ' + pkg.digest),
      el('small', 'muted', '能力 · ' + pkg.manifest.capabilities.join('、')),
      pkg.registeredTools.length ? el('small', 'muted', '当前实际工具 · ' + pkg.registeredTools.join('、')) : null,
      pkg.availableBackendTools.length ? el('small', 'muted', '此版本受控后端入口（授权启用后注册） · ' + pkg.availableBackendTools.map(tool => tool.name).join('、')) : null,
      el('small', 'muted', '系统依赖 · 尚未探测；当前操作系统 ' + catalog.platform),
      pkg.skills.length ? el('small', 'muted', 'Skill · ' + pkg.skills.join('、')) : null,
      pkg.dependencyFiles.length ? el('small', 'muted', '依赖说明 · ' + pkg.dependencyFiles.join('、') + '；不会自动安装') : null,
      el('small', 'muted', [pkg.hasCode ? '需信任此摘要的本机代码' : '无 JavaScript 入口', pkg.hasNetwork ? '需另行授权网络' : '未声明网络能力'].join(' · ')),
      el('small', 'muted', pkg.nextAction),
      pkg.error ? el('p', 'form-err', pkg.error) : null
    ))
  ], [
    btn('安装并审查所选', async () => {
      const selected = choices.filter(choice => choice.selected.checked).map(choice => choice.pkg);
      if (!selected.length) { notice('请选择插件'); return; }
      await api('/chat/plugins/catalog', { action: 'stage', ids: selected.map(pkg => pkg.id), expectedDigests: Object.fromEntries(selected.map(pkg => [pkg.id, pkg.digest])) });
      const pending = selected.filter(pkg => !pkg.enabled || pkg.currentDigest !== pkg.digest);
      if (!pending.length) { notice('所选内容已启用，保留现有状态'); await catalogLibrary(back); return; }
      const reviews = [];
      for (const pkg of pending) reviews.push({ id: pkg.id, data: await plug({ action: 'review', id: pkg.id }) });
      await reviewCatalogBatch(reviews, back);
    }, 'primary'),
    btn('返回插件列表', () => extensions(back), 'ghost')
  ], { back: () => extensions(back), wide: true });
}

async function reviewCatalogBatch(reviews, back) {
  const trust = el('input'); trust.type = 'checkbox';
  const network = el('input'); network.type = 'checkbox';
  const hasCode = reviews.some(item => item.data.manifest.entry || item.data.manifest.controlledBackend);
  const hasNetwork = reviews.some(item => item.data.manifest.capabilities.some(cap => cap.startsWith('network.')));
  displayDialog('审查默认库所选版本', [
    el('p', 'muted', '以下版本已暂存。只有点击授权并启用才会执行代码；不会授予后台任务、私有目录、账户或新增服务目的地权限。'),
    ...reviews.map(({ data }) => el('details', 'fold-card',
      el('summary', '', data.manifest.name + ' ' + data.manifest.version),
      el('p', 'muted', '内容 SHA-256 · ' + data.digest),
      el('p', 'muted', '能力 · ' + data.manifest.capabilities.join('、')),
      ...data.files.map(file => el('details', 'fold-card', el('summary', '', file.path),
        file.before ? el('pre', 'text', file.before) : null,
        file.after ? el('pre', 'text', file.after) : null))
    )),
    hasCode ? el('p', 'form-err', '本机代码仍共享当前操作系统用户权限；工作子进程提供故障隔离，不是 OS 沙箱。') : null,
    hasCode ? el('label', 'field', trust, el('span', 'field-label', '已审查并信任以上固定摘要版本的本机代码')) : null,
    hasNetwork ? el('label', 'field', network, el('span', 'field-label', '授权以上声明网络能力的固定摘要版本访问网络')) : null
  ], [
    btn('授权并启用所选版本', async () => {
      if (hasCode && !trust.checked || hasNetwork && !network.checked) { notice('请明确勾选需要授予的权限'); return; }
      const completed = [];
      try {
        for (const { id, data } of reviews) {
          await plug({ action: 'activate', id, digest: data.digest, trustCode: trust.checked, allowNetwork: network.checked });
          completed.push(id);
        }
      } catch (error) {
        notice('已启用 ' + (completed.join('、') || '无') + '；后续未完成：' + error.message);
        await extensions(back);
        return;
      }
      await extensions(back);
    }, 'primary'),
    btn('保留待审，返回', () => extensions(back), 'ghost')
  ], { back: () => extensions(back), wide: true });
}

async function documentTools(back) {
  const dependency = body => api('/chat/plugins/dependencies', body);
  const state = await dependency();
  const labels = { markitdown: 'MarkItDown', ripgrep: 'ripgrep', pandoc: 'Pandoc', libreoffice: 'LibreOffice' };
  const descriptions = { markitdown: '提取 Office、PDF 和 HTML 正文', ripgrep: '本机文件名和正文检索',
    pandoc: 'Markdown、DOCX、HTML 和 PPTX 转换', libreoffice: '将 Office 文档渲染为 PDF' };
  const cards = state.tools.map(tool => {
    const label = labels[tool.id];
    const install = async () => {
      if (!await confirmDialog({ title: '安装 ' + label, body: '从官方上游下载固定版本并安装到工作台数据目录？', confirmLabel: '下载并安装' })) return;
      await dependency({ tool: tool.id, action: 'install', confirmed: true });
      await documentTools(back);
    };
    const uninstall = async () => {
      if (!await confirmDialog({ title: '卸载 ' + label, body: '停用这个工作台安装的副本，并将它归档到同级目录？', confirmLabel: '归档并卸载', destructive: true })) return;
      await dependency({ tool: tool.id, action: 'uninstall', confirmed: true });
      await documentTools(back);
    };
    return el('article', 'record',
      el('div', 'record-head', el('strong', '', label), el('span', 'badge ' + (tool.available ? 'online' : ''), tool.available ? '依赖可用' : '待安装')),
      el('p', 'muted', descriptions[tool.id]),
      el('small', 'muted', [tool.version || tool.pinnedVersion, tool.license, '本机处理'].filter(Boolean).join(' · ')),
      el('small', 'muted', tool.path || tool.reason || ''),
      el('small', 'muted', tool.source),
      el('div', 'actions', tool.canInstall && !tool.managed ? btn('安装', install, 'secondary btn-xs') : null,
        tool.canInstall && tool.managed ? btn('卸载本机副本', uninstall, 'destructive-ghost btn-xs') : null)
    );
  });
  displayDialog('本机文档工具', cards, [btn('重新检测', () => documentTools(back), 'secondary')], { back, wide: true });
}

function importLocal(back) {
  form('导入插件或标准 Skill', [
    { key: 'path', label: '本机目录或 ZIP 文件的绝对路径', required: true },
    { key: 'id', label: 'Pi Skill 包 ID（导入 Pi package 时填写）' },
    { key: 'projectId', label: '限定项目 ID（可留空）' }
  ], '生成待审查版本', async values => {
    await plug({ action: 'stage', ...values, projectId: values.projectId || undefined });
    await extensions(back);
  }, { back: () => extensions(back) });
}

function importGit(back) {
  form('导入固定 GitHub 提交', [
    { key: 'github', label: '仓库 owner/repo', required: true },
    { key: 'commit', label: '完整的 Git commit ID', required: true }
  ], '下载待审查版本', async values => {
    await plug({ action: 'stage', ...values });
    await extensions(back);
  }, { back: () => extensions(back) });
}

function apiTool(back) {
  const manifest = {
    id: 'my-api', name: '业务查询', version: '1.0.0', hostApi: 1, description: '查询业务数据。',
    capabilities: ['tools', 'network.api'],
    httpTools: [{
      name: 'lookup', description: '按标识查询业务记录。', endpoint: 'https://example.org/api',
      path: '/items/{id}', method: 'GET',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false }
    }]
  };
  form('添加或更新声明式 API 扩展', [
    { key: 'manifest', label: '插件清单 JSON', type: 'textarea', value: JSON.stringify(manifest, null, 2), required: true },
    { key: 'projectId', label: '限定项目 ID（可留空）' }
  ], '生成待审查版本', async values => {
    await plug({ action: 'stageManifest', manifest: JSON.parse(values.manifest), projectId: values.projectId || undefined });
    await extensions(back);
  }, { back: () => extensions(back) });
}

async function review(p, version, canActivate = true, back) {
  const data = await plug({ action: 'review', id: p.id, version });
  const mode = version === 'previous' ? 'rollback' : 'activate';
  const manifest = data.manifest;
  const hasCode = Boolean((manifest.entry || manifest.controlledBackend) && data.source !== 'bundled');
  const hasNetwork = manifest.capabilities.some(cap => cap.startsWith('network.'));

  const files = data.files.map(file => el('details', 'fold-card',
    el('summary', '', file.path),
    file.before ? el('div', 'muted', el('strong', '', '之前'), el('pre', 'text', file.before)) : null,
    file.after ? el('div', '', el('strong', '', '当前'), el('pre', 'text', file.after)) : null,
    btn('读取完整文本', async () => {
      const result = await plug({ action: 'source', id: p.id, version, digest: data.digest, path: file.path });
      displayDialog(file.path, [el('pre', 'text', result.text)], [
        btn('返回审查', () => review(p, version, canActivate, back), 'secondary')
      ], { back: () => review(p, version, canActivate, back), wide: true });
    }, 'ghost btn-xs')
  ));

  displayDialog('审查 ' + manifest.name, [
    el('small', 'muted', manifest.version + ' · ' + data.source),
    el('p', '', manifest.description),
    el('small', 'muted', '能力 · ' + manifest.capabilities.join('、')),
    data.addedCapabilities.length ? el('small', 'muted', '新增能力 · ' + data.addedCapabilities.join('、')) : null,
    hasCode ? el('p', 'form-err', '这是本机可执行代码。启用后代码具有与工作台进程相同的权限。') : null,
    hasNetwork ? el('p', 'muted', '此版本可以把查询、URL 或已配置的业务参数发送到网络服务。') : null,
    ...files
  ], [
    canActivate ? btn(mode === 'rollback' ? '确认回滚' : '确认启用', async () => {
      const authorization = await choosePluginAuthorization(manifest, data, mode);
      if (!authorization) { await review(p, version, canActivate, back); return; }
      await plug({ action: mode, id: p.id, digest: data.digest, ...authorization });
      await extensions(back);
    }, 'primary') : null,
    version !== 'previous' ? btn('静态验证', async () => {
      const result = await plug({ action: 'validate', id: p.id });
      notice('通过 ' + result.checks.join('、') + '。本次为静态检查。');
    }, 'secondary') : null,
    btn('导出 ZIP', async () => {
      const result = await plug({ action: 'export', id: p.id, version });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([Uint8Array.from(atob(result.data), s => s.charCodeAt(0))], { type: 'application/zip' }));
      link.download = result.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, 'ghost'),
    btn('返回列表', () => extensions(back), 'ghost')
  ], { back: () => extensions(back), wide: true });
}

function choosePluginAuthorization(manifest, data, mode) {
  const hasCode = Boolean((manifest.entry || manifest.controlledBackend) && data.source !== 'bundled');
  const hasNetwork = manifest.capabilities.some(capability => capability.startsWith('network.'));
  const trust = el('input');
  trust.type = 'checkbox';
  const network = el('input');
  network.type = 'checkbox';
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const buttons = [];
    buttons.push(btn('取消', () => {
      $('dialog').close();
      finish(null);
    }, 'ghost'));
    buttons.push(btn(mode === 'rollback' ? '授权并回滚' : '授权并启用', () => {
      if (hasCode && !trust.checked || hasNetwork && !network.checked) {
        notice('请分别勾选需要授予的权限');
        return;
      }
      $('dialog').close();
      finish({ trustCode: trust.checked, allowNetwork: network.checked });
    }, 'primary'));
    const dialog = displayDialog(mode === 'rollback' ? '确认插件回滚' : '确认插件授权', [
      el('p', 'text', manifest.name + ' ' + manifest.version),
      el('p', 'muted', 'SHA-256 · ' + data.digest),
      el('p', 'muted', '声明能力 · ' + manifest.capabilities.join('、')),
      data.addedCapabilities.length ? el('p', 'muted', '新增能力 · ' + data.addedCapabilities.join('、')) : null,
      hasCode ? el('p', 'form-err', '可执行代码运行在独立工作子进程中（提供环境裁剪与故障隔离，不等同于 OS 沙箱），仍共享当前用户的本机文件与网络权限。静态检查不能证明代码安全。') : null,
      hasNetwork ? el('p', 'muted', '网络能力会允许插件向其实现或配置的网络服务发送请求。') : null,
      hasCode ? el('label', 'field', trust, el('span', 'field-label', '我已审查此摘要版本的代码，并授权其执行')) : null,
      hasNetwork ? el('label', 'field', network, el('span', 'field-label', '我授权此摘要版本使用声明的网络能力')) : null,
      ...data.files.map(file => el('details', 'fold-card',
        el('summary', '', file.path),
        file.before ? el('div', 'muted', el('strong', '', '之前'), el('pre', 'text', file.before)) : null,
        file.after ? el('div', '', el('strong', '', '新版本'), el('pre', 'text', file.after)) : null))
    ], buttons, { wide: true }).dialog;
    dialog.addEventListener('close', () => finish(null), { once: true });
  });
}

function configure(p, back) {
  const web = p.id === 'web';
  const fields = web ? [
    { key: 'provider', label: '搜索服务', options: [{ id: '', name: '仅网页读取' }, { id: 'brave', name: 'Brave Search' }, { id: 'searxng', name: 'SearXNG' }], value: p.config.provider || '' },
    { key: 'endpoint', label: 'SearXNG JSON 搜索端点', value: p.config.endpoint, placeholder: 'https://example.org/search' },
    { key: 'keyEnv', label: 'Brave 密钥的环境变量名', value: p.config.keyEnv, placeholder: 'MAOQIU_PLUGIN_KEY_BRAVE' },
    { key: 'privateLan', label: '允许连接指定局域网 SearXNG', options: [{ id: 'off', name: '关闭' }, { id: 'on', name: '仅访问私网目标，HTTP 为明文' }], value: p.config.privateLan ? 'on' : 'off' },
    { key: 'proxy', label: '公开网页代理', options: [{ id: 'environment', name: '使用代理设置或环境变量' }, { id: 'direct', name: '始终直连' }], value: p.config.proxy || 'environment' },
    { key: 'proxyUrl', label: 'HTTP CONNECT 代理地址（可选）', value: p.config.proxyUrl, placeholder: 'http://127.0.0.1:7890' },
    { key: 'language', label: '默认语言', value: p.config.language },
    { key: 'region', label: '默认地区', value: p.config.region },
    { key: 'maxResults', label: '结果数上限', type: 'number', value: p.config.maxResults },
    { key: 'timeoutMs', label: '超时（毫秒）', type: 'number', value: p.config.timeoutMs }
  ] : [{ key: 'json', label: '配置 JSON（密钥填写环境变量引用）', type: 'textarea', value: JSON.stringify(p.config, null, 2) }];

  form('配置 ' + p.id, fields, '保存', async values => {
    const config = web
      ? Object.fromEntries(Object.entries(values).filter(([key, v]) => v && key !== 'privateLan')
        .map(([key, v]) => [key, ['maxResults', 'timeoutMs'].includes(key) ? Number(v) : v]))
      : JSON.parse(values.json || '{}');
    if (web && values.privateLan === 'on') {
      const ok = await confirmDialog({
        title: '确认局域网访问',
        body: '允许此插件访问填写的局域网搜索端点？',
        confirmLabel: '允许'
      });
      if (!ok) return;
      config.privateLan = true;
    }
    const network = p.enabled && p.current.manifest.capabilities.some(cap => cap.startsWith('network.'));
    if (network) {
      const ok = await confirmDialog({
        title: '确认网络配置',
        body: '应用此插件的网络配置？',
        confirmLabel: '确认应用'
      });
      if (!ok) return;
    }
    await plug({ action: 'configure', id: p.id, config, allowNetwork: network });
    await extensions(back);
  }, { back: () => extensions(back) });
}

function testPlugin(p, back) {
  const web = p.id === 'web';
  const fields = web ? [
    { key: 'kind', label: '测试内容', options: [{ id: 'search', name: '搜索' }, { id: 'read', name: '读取网页' }], value: 'read' },
    { key: 'value', label: '公开搜索词或网页 URL', required: true }
  ] : [
    { key: 'json', label: '测试输入 JSON', type: 'textarea', value: '{}' }
  ];
  form('测试 ' + p.id, fields, '发送测试请求', async values => {
    const input = web ? values : JSON.parse(values.json || '{}');
    const result = await plug({ action: 'test', id: p.id, input });
    displayDialog('测试结果', [el('pre', 'text', JSON.stringify(result, null, 2))], [
      btn('返回插件列表', () => extensions(back), 'secondary')
    ], { back: () => extensions(back), wide: true });
  }, { back: () => extensions(back) });
}
