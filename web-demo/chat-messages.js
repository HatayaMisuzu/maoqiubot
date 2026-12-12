import { state } from './lib.js';

const instance = id => state.instances.find(i => i.id === id);
export const actorLabel = actor =>
  actor?.kind === 'user'
    ? '你'
    : actor?.id === 'main' && actor?.kind !== 'tool'
      ? '毛球'
      : actor?.kind === 'tool'
        ? '工具回执'
        : actor?.kind === 'system'
          ? '工作台'
          : instance(actor?.id)?.name || actor?.id || '工作台';
const commTypes = {
  assignment: '委派',
  question: '澄清问题',
  request: '协作请求',
  progress: '进度',
  blocked: '阻塞',
  handoff: '交接',
  delivery: '交付',
  reply: '回复',
  control: '转达',
  review: '验收',
  recovery: '恢复记录',
  task_continue: '续派任务',
  bot_message: 'Bot 对话',
  user_message: '用户发言',
  input_required: '请求回应',
  question_notice: '追问通知',
  blocked_notice: '阻塞通知',
  request_notice: '协作请求通知',
  clarification_notice: '澄清通知',
  delivery_notice: '交付通知'
};
export const commLabel = comm =>
  actorLabel(comm.sender) + ' → ' + actorLabel(comm.recipient) + (commTypes[comm.type] ? ' · ' + commTypes[comm.type] : '');

export const referenceTypes = { message: '消息', record: '记录', source: '原件', attachment: '附件' };
const toolLabels = {
  workbench_config_get: '读取工作台配置',
  workbench_context_manage: '管理上下文与记忆整理',
  workbench_model_manage: '管理主聊模型配置',
  workbench_persona_manage: '调整小毛球人格设定',
  workbench_bot_configure: '配置工作 Bot 策略',
  workbench_policy_manage: '调整主聊权限与预算',
  workbench_self_diagnose: '执行工作台自检诊断',
  workbench_optimization_manage: '管理工作台优化提案',
  task_delegate: '委派任务给工作 Bot',
  task_control: '控制运行中的任务',
  task_list: '查看任务列表',
  task_progress: '查看任务进度',
  task_check_delivery: '核对任务交付成果',
  memory_save: '保存长期记忆',
  memory_update: '更新长期记忆',
  memory_forget: '遗忘长期记忆',
  memory_search: '检索长期记忆',
  home_project_create: '创建新项目',
  home_record_save: '保存项目记录',
  home_record_update: '更新项目记录',
  home_space_change: '调整空间布局',
  home_collection_entries: '读写空间集合条目',
  home_dynamic_space_setup: '建立或更新动态空间',
  project_work_stop: '按范围停止关联工作',
  automation_manage: '管理自动任务计划',
  goal_manage: '管理持续推进目标',
  bot_native_import: '导入原生会话',
  bot_thread_model: '切换工作话题模型',
  bot_workspaces: '配置项目工作区',
  bot_desktop_save: '保存桌面实例配置',
  bot_desktop_reconnect: '重启本机连接器',
  local_files_read: '读取授权文件',
  local_files_write: '写入授权文件',
  local_files_open: '打开本机文件',
  local_files_reveal: '在资源管理器中定位文件',
  desktop_windows_list: '查看当前桌面应用窗口',
  project_work_context: '找回项目工作现场',
  plugin_activate: '启用插件扩展',
  plugin_switch: '切换插件状态',
  plugin_scaffold: '生成插件草稿',
  utility_daily: '管理待办与提醒',
  tool_catalog_search: '检索已授权工具目录',
  tool_schema_read: '读取工具参数定义',
  subbot_manage: '管理小毛球',
  team_manage: '管理协作小组',
  project_spec_manage: '管理项目共享规范',
  bot_memory_manage: '管理隔离工作记忆',
  bot_message_send: '发送协作消息',
  bot_messages_list: '查看协作消息',
  supervision_overview: '查看毛球监督总览',
  local_files_search: '搜索授权本地文件',
  local_files_edit: '编辑授权本地文件',
  data_process: '结构化数据处理',
  deliverable_create: '生成并校验交付物',
  deliverable_update: '更新交付物版本',
  deliverable_verify: '核验交付物完整性',
  deliverable_list: '查看项目交付物',
  agent_model_manage: '管理外接 Agent 模型与供应商',
  web__search: '联网搜索',
  web__read: '阅读网页正文',
  web_archive: '归档网页资料',
  home_search: '检索毛球之家资料',
  home_get: '读取毛球之家条目',
  utility_calculate: '精确计算',
  utility_clock: '获取当前时间',
  skill_list: '查看可用 Skill',
  skill_read: '读取 Skill 指南',
  document_convert: '转换文档格式',
  workboard_manage: '管理任务板',
  model_hub_manage: '管理工作模型资源池',
  subbot_role_manage: '管理长期岗位',
  subbot_role_improve: '评估岗位改进',
  chat_budget_continue: '续行已暂停任务',
  shared_material_read: '读取分享资料',
  thread_share: '分享历史上下文',
  history_search: '检索历史对话',
  plugin_list: '查看扩展插件列表',
  plugin_review: '核对插件变更'
};
export const humanToolName = name => toolLabels[name] || name;

export function summarizeApprovalArgs(args) {
  if (!args || typeof args !== 'object') return [];
  const rows = [];
  const push = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    rows.push([k, typeof v === 'string' ? v : JSON.stringify(v)]);
  };
  if (args.action) {
    const actionMap = {
      select: '切换选择',
      update_params: '调整参数',
      toggle: '切换启用状态',
      update_settings: '更新配置',
      update: '更新',
      append_rule: '追加交互规范',
      reset: '恢复默认',
      propose_update: '更新权限策略',
      apply: '应用优化提案',
      revert: '回滚优化',
      create: '创建',
      delete: '删除',
      pause: '暂停',
      resume: '恢复',
      set_thread_budget: '调整会话工具预算',
      reset_context: '重置上下文',
      register_api_bot: '注册为工作 Bot',
      update_defaults: '修改实例默认模型与供应商',
      rollback: '回滚上一份配置'
    };
    push('操作', actionMap[args.action] || String(args.action));
  }
  if (args.title) push('标题', String(args.title));
  if (args.goal) push('目标', String(args.goal).slice(0, 140));
  if (args.instanceId) push('工作 Bot', instance(args.instanceId)?.name || String(args.instanceId));
  if (args.providerId) push('供应商', String(args.providerId));
  if (args.modelId) push('模型', String(args.modelId));
  if (args.reasoningEffort) push('推理强度', String(args.reasoningEffort));
  if (args.text) push('内容', String(args.text).slice(0, 160));
  if (args.body) push('内容', String(args.body).slice(0, 160));
  if (args.settings && typeof args.settings === 'object') {
    push(
      '变更项',
      Object.entries(args.settings)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join('，')
        .slice(0, 220)
    );
  }
  if (args.params && typeof args.params === 'object') {
    push(
      '变更参数',
      Object.entries(args.params)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join('，')
        .slice(0, 220)
    );
  }
  if (args.policy && typeof args.policy === 'object') {
    push(
      '权限调整',
      Object.entries(args.policy)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join('，')
        .slice(0, 220)
    );
  }
  if (!rows.length) {
    for (const [k, v] of Object.entries(args).slice(0, 4)) push(k, v);
  }
  return rows;
}

export function isVisibleMessage(m, t) {
  if (m.kind === 'deleted_message') return false;
  const comm = m.data?.communication;
  const hasLinkedOtherTask = Boolean(m.taskId && m.taskId !== t?.taskId);
  const hasClarificationNotice = Boolean(
    m.data?.communicationId &&
    m.data?.workThreadId &&
    ['clarification_notice', 'question_notice', 'blocked_notice', 'request_notice'].includes(comm?.type)
  );
  return !(
    !m.text &&
    ['completed', 'accepted'].includes(m.kind) &&
    !m.data?.webReferences?.length &&
    !m.data?.webResult &&
    !m.data?.usedMemories?.length &&
    !m.data?.recalledMaterials?.length &&
    !m.data?.deliveryCheck &&
    !m.data?.attachmentIds?.length &&
    !m.refs?.length &&
    !hasClarificationNotice &&
    !m.data?.workThreadId &&
    !hasLinkedOtherTask
  );
}
