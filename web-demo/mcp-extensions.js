import { api, btn, confirmDialog, displayDialog, el, form, notice } from './lib.js';

const plug = body => api('/chat/plugins', body);
const lines = text => (text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);

export function mcpCard(server, refresh, safe) {
  const run = async action => { await plug({ action, id: server.id }); await refresh(); };
  const status = server.loaded ? '已启用' : server.enabled ? '等待连接' : server.installed ? '已停用' : '待配置';
  const count = server.tools.filter(tool => tool.granted).length;
  return el('article', 'record',
    el('div', 'record-head', el('strong', '', server.name), el('span', 'badge ' + (server.loaded ? 'online' : ''), status)),
    el('small', 'muted', [server.version, server.source, server.network ? '网络访问' : '本机进程',
      server.ownerOnly ? '限所有者' : null, server.config?.projectId].filter(Boolean).join(' · ')),
    server.dependency ? el('small', 'muted', server.dependency) : null,
    server.error ? el('p', 'form-err', server.error) : null,
    server.tools.length && !safe ? btn(`工具授权（${count}/${server.tools.length}）`, () => grantMcp(server, refresh), 'ghost btn-xs') : null,
    safe ? null : el('div', 'actions',
      btn(server.installed ? '配置' : '设置连接', () => configureMcp(server, refresh), 'secondary btn-xs'),
      server.installed ? btn('测试并发现工具', async () => {
        const result = await plug({ action: 'mcp_test', id: server.id });
        notice(`连接成功，发现 ${result.tools?.length || 0} 个可授权工具。`);
        const updated = (await plug()).mcpServers.find(item => item.id === server.id);
        if (updated?.tools.length) grantMcp(updated, refresh);
        else await refresh();
      }, 'secondary btn-xs') : null,
      server.enabled ? btn('停用', () => run('mcp_disable'), 'ghost btn-xs') :
        count ? btn('启用', () => run('mcp_enable'), 'primary btn-xs') : null,
      server.installed ? btn('卸载配置', async () => {
        if (await confirmDialog({ title: '卸载 MCP 配置', body: '移除连接设置及其工具授权？', confirmLabel: '卸载配置', destructive: true })) {
          await run('mcp_uninstall');
        }
      }, 'destructive-ghost btn-xs') : null
    )
  );
}

export function addMcp(refresh) {
  form('添加 MCP 服务', [{ key: 'kind', label: '连接方式', options: [
    { id: 'http', name: '远程 Streamable HTTP' }, { id: 'stdio', name: '本机 stdio' }
  ] }], '继续', values => configureMcp({ kind: values.kind, name: 'MCP 服务' }, refresh), { back: refresh });
}

function configureMcp(server, refresh) {
  const config = server.config || {};
  const kind = server.kind;
  const fields = [
    !server.id ? { key: 'id', label: '插件 ID（以 mcp- 开头）', required: true, placeholder: 'mcp-my-service' } : null,
    kind === 'http' ? { key: 'endpoint', label: 'Streamable HTTP 的 HTTPS 端点', required: true, value: config.endpoint } : null,
    kind === 'stdio' ? { key: 'command', label: '可信本机可执行文件的绝对路径', required: true, value: config.command } : null,
    kind === 'stdio' ? { key: 'args', label: '启动参数（每行一个）', type: 'textarea', value: config.args?.join('\n') } : null,
    kind === 'github' ? { key: 'repositories', label: '授权的 owner/repo（每行一个）', required: true, type: 'textarea', value: config.repositories?.join('\n') } : null,
    kind === 'browser' ? { key: 'origins', label: '允许的 HTTPS 站点（每行一个）', required: true, type: 'textarea', value: config.origins?.join('\n'), placeholder: 'https://example.org' } : null,
    kind === 'browser' ? { key: 'writeOrigin', label: '允许确认后提交表单的站点（可留空）', value: config.writeOrigin } : null,
    ['github', 'context7', 'http'].includes(kind) ? { key: 'keyEnv', label: '密钥环境变量名（只填变量名）', value: config.keyEnv,
      placeholder: `MAOQIU_MCP_KEY_${kind.toUpperCase()}` } : null,
    { key: 'projectId', label: '限定项目 ID（可留空）', value: config.projectId }
  ].filter(Boolean);
  form('配置 ' + server.name, fields, '保存设置', async values => {
    const ok = await confirmDialog({ title: '确认 MCP 连接', body: kind === 'stdio'
      ? '所选程序将以工作台的本机权限运行。请确认程序和启动参数均来自可信来源。'
      : '工作台将连接所选服务。连接后可逐项授权工具。', confirmLabel: '授权连接' });
    if (!ok) return;
    await plug({ action: 'mcp_configure', ...config, ...values, id: server.id || values.id, kind, authorize: true,
      args: lines(values.args), repositories: lines(values.repositories), origins: lines(values.origins), tools: config.tools || [] });
    await refresh();
  }, { back: refresh, wide: true });
}

function grantMcp(server, refresh) {
  const background = el('input');
  background.type = 'checkbox';
  background.checked = server.allowBackground;
  const subbots = el('input');
  subbots.type = 'checkbox';
  subbots.checked = server.allowSubbots;
  const checks = server.tools.map(tool => {
    const check = el('input');
    check.type = 'checkbox';
    check.checked = !!tool.granted;
    const read = el('input');
    read.type = 'checkbox';
    read.checked = !!tool.approvedRead;
    const test = tool.granted && (server.kind !== 'browser' || tool.name === 'browser_navigate');
    const row = el('article', 'record', el('label', 'field', check, el('span', 'field-label', tool.name)),
      tool.description ? el('p', 'muted', tool.description) : null,
      tool.confirm ? el('small', 'muted', '调用时确认') : null,
      tool.eligibleRead ? el('label', 'field', read, el('span', 'field-label', '我已审查此工具，允许在已授予的范围内自动执行只读调用')) : null,
      el('details', 'fold-card', el('summary', '', '参数定义'), el('pre', 'text', JSON.stringify(tool.parameters, null, 2))),
      test ? btn('测试调用', () => testMcp(server, tool, refresh), 'secondary btn-xs') : null);
    return { check, read, tool, row };
  });
  const settings = server.kind === 'browser' ? [] : [
    el('label', 'field', background, el('span', 'field-label', '允许明确选择工具的自动计划和目标使用')),
    el('label', 'field', subbots, el('span', 'field-label', '允许另外获授扩展、工具和资料共享的小毛球使用'))
  ];
  displayDialog(server.name + ' 的工具', [...settings, ...checks.map(item => item.row)], [
    btn('保存工具授权', async () => {
      const tools = checks.filter(item => item.check.checked).map(item => item.tool.name);
      const autoApproveReadTools = checks.filter(item => item.check.checked && item.tool.eligibleRead && item.read.checked).map(item => item.tool.name);
      await plug({ action: 'mcp_configure', ...server.config, id: server.id, authorize: true, tools,
        allowBackground: server.kind !== 'browser' && background.checked,
        allowSubbots: server.kind !== 'browser' && subbots.checked,
        autoApproveReads: autoApproveReadTools.length > 0, autoApproveReadTools });
      await refresh();
    }, 'primary')
  ], { back: refresh, wide: true });
}

function testMcp(server, tool, refresh) {
  form('测试 ' + tool.name, [{ key: 'args', label: '调用参数 JSON', type: 'textarea', value: '{}' }], '执行测试', async values => {
    const confirmed = tool.confirm && await confirmDialog({ title: '确认实际调用', body: '使用填写的参数执行此工具？', confirmLabel: '执行' });
    if (tool.confirm && !confirmed) return;
    const result = await plug({ action: 'mcp_test', id: server.id, tool: tool.name, arguments: JSON.parse(values.args), confirmed });
    const back = () => grantMcp(server, refresh);
    displayDialog('MCP 测试结果', [el('pre', 'text', JSON.stringify(result, null, 2))], [], { back, wide: true });
  }, { back: () => grantMcp(server, refresh) });
}
