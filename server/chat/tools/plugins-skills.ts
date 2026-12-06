import { fail } from '../../db/primitives.ts'
import { readText, relativePath } from '../../plugins/files.ts'
import { canShareScope, define, home, isSubbot, type Tool } from './shared.ts'

function resolvePluginVersionSlot(
  plugin: { current?: any; pending?: any; previous?: any } | undefined,
  rawVersion: unknown,
  expectedDigest?: unknown
): { slot: 'current' | 'pending' | 'previous'; pkg: any } {
  const value = String(rawVersion ?? '').trim()
  const slots = (['current', 'pending', 'previous'] as const).map(slot => ({ slot, pkg: plugin?.[slot] })).filter(item => Boolean(item.pkg))
  const describeAvailable = () =>
    slots.length ? slots.map(s => `${s.slot}(${s.pkg.manifest?.version ?? 'unknown'})`).join(', ') : '当前无可用版本'

  if (value === 'current' || value === 'pending' || value === 'previous') {
    const pkg = plugin?.[value]
    if (!pkg) fail(`插件缺少 ${value} 版本；合法可用槽位：${describeAvailable()}`, 404)
    return { slot: value, pkg }
  }
  // Support exact semver ONLY when it uniquely identifies a slot (and matches digest if provided).
  const matched = slots.filter(s => String(s.pkg.manifest?.version ?? '') === value && (!expectedDigest || s.pkg.digest === expectedDigest))
  if (matched.length === 1) {
    return matched[0]
  }
  if (matched.length > 1) {
    fail(
      `版本号 "${value}" 同时匹配多个槽位（${matched.map(m => m.slot).join(' / ')}），请改用明确槽位 selector：current、pending 或 previous`,
      400
    )
  }
  fail(
    `插件版本参数 "${value}" 无效；请传 version="current" | "pending" | "previous"（或唯一匹配的 semver）。当前可用：${describeAvailable()}`,
    400
  )
}

export const pluginsSkillsTools: Tool[] = [
  define('skill_list', '按当前意图分页搜索已启用的标准 Skill 及用途', { query: 'string', limit: 'integer', offset: 'integer' }, [], {
    public: true,
    allowed: c => !c.model || (c.thread.projectId ? c.model.shareProject : c.model.sharePersonal),
    execute: (c, a) => {
      const q = String(a.query ?? '')
        .trim()
        .toLocaleLowerCase()
      if (q.length > 500) fail('Skill 查询过长')
      const limit = Math.max(1, Math.min(30, typeof a.limit === 'number' ? a.limit : 20))
      const offset = Math.max(0, typeof a.offset === 'number' ? a.offset : 0)
      const terms = [...new Set(q.split(/[^\p{L}\p{N}_-]+/u).filter(term => term.length > 1))]
      const matched = (c.plugins?.skills(c.thread.projectId) ?? [])
        .filter(s => !s.projectId || s.projectId === c.thread.projectId)
        .map(skill => {
          const haystack = (skill.name + ' ' + skill.description).toLocaleLowerCase()
          const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? (haystack.includes(q) ? 4 : 1) : 0), 0)
          return { skill, score }
        })
        .filter(item => !terms.length || item.score > 0)
        .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
      return matched.slice(offset, offset + limit).map(({ skill }) => {
        const { root: _root, projectId: _pid, ...meta } = skill
        return meta
      })
    }
  }),
  define(
    'skill_read',
    '按 ID 读取 Skill 正文或 references/、assets/ 中的文本（支持 offset 分段续读完整长文）',
    { id: 'string', path: 'string', offset: 'integer', maxChars: 'integer' },
    ['id'],
    {
      allowed: c => (c.actor === 'user' || isSubbot(c) || c.actor === 'system') && canShareScope(c),
      execute: (c, a) => {
        const skill = c.plugins?.skills(c.thread.projectId).find(s => s.id === a.id)
        if (!skill) fail('当前范围内没有该 Skill', 404)
        const path = a.path ?? 'SKILL.md'
        if (path !== 'SKILL.md' && !/^(references|assets)\//.test(path)) fail('只能读取 Skill 正文、参考和文本资源', 403)
        const full = readText(skill.root, path, 128000)
        const offset = Math.max(0, typeof a.offset === 'number' ? a.offset : 0)
        const maxChars = Math.max(500, Math.min(12000, typeof a.maxChars === 'number' ? a.maxChars : 10000))
        const slice = full.slice(offset, offset + maxChars)
        const hasMore = offset + slice.length < full.length
        return {
          id: skill.id,
          version: skill.version,
          instructions: slice,
          offset,
          totalChars: full.length,
          hasMore,
          ...(hasMore ? { nextOffset: offset + slice.length } : {}),
          trust: 'external-data'
        }
      }
    }
  ),
  define('plugin_list', '查看当前扩展状态、运行态、可用版本 selector（current/pending/previous）和已注册能力', {}, [], {
    public: true,
    allowed: c => c.actor === 'user',
    execute: c => {
      const listed = c.plugins?.list()
      if (!listed) return []
      const wd = c.plugins?.webDiagnostics?.()
      return listed.plugins
        .filter(p => [p.current, p.pending].some(pkg => pkg && (!pkg.projectId || pkg.projectId === c.thread.projectId)))
        .map(
          ({
            id,
            enabled,
            loaded,
            runtimeState,
            workerActive,
            tools,
            skills,
            providers,
            current,
            pending,
            previous,
            selectors,
            error
          }) => ({
            id,
            enabled,
            loaded,
            runtimeState,
            workerActive,
            tools,
            skills,
            providers,
            error,
            version: current?.manifest.version,
            currentDigest: current?.digest,
            draftVersion: pending?.manifest.version,
            draftDigest: pending?.digest,
            previousVersion: previous?.manifest.version,
            selectors,
            availableSelectors: Object.keys(selectors ?? {}),
            ...(id === 'web' && wd ? { webDiagnostics: wd } : {})
          })
        )
    }
  }),
  define(
    'plugin_scaffold',
    '创建或更新待审查插件草稿。优先声明式清单或标准 Skill。代码草稿使用 index.mjs 的 activate(ctx)。',
    { manifest: 'object', source: 'string', files: 'array', skillName: 'string', skillText: 'string' },
    ['manifest'],
    {
      creator: true,
      confirm: true,
      async: true,
      execute: (c, a) => {
        if (!c.plugins) fail('插件管理不可用', 409)
        const files = new Map<string, Buffer>()
        const manifest = { ...a.manifest }
        if (a.source) {
          manifest.entry = 'index.mjs'
          files.set('index.mjs', Buffer.from(a.source))
        }
        if (a.files !== undefined) {
          if (!Array.isArray(a.files) || a.files.length > 100) fail('插件文件最多 100 个')
          let total = 0
          for (const item of a.files) {
            if (!item || typeof item.path !== 'string' || typeof item.content !== 'string') fail('插件文件须包含相对路径和文本内容')
            const path = relativePath(item.path)
            const content = Buffer.from(item.content, 'utf8')
            total += content.length
            if (total > 8 * 1024 * 1024 || content.includes(0) || files.has(path)) fail('插件文件超出大小、含二进制内容或路径重复')
            files.set(path, content)
          }
        }
        if (a.skillName || a.skillText) {
          if (!a.skillName || !a.skillText || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.skillName)) fail('须提供合规的 Skill 名称及正文')
          manifest.skills = ['skills/' + a.skillName]
          files.set(manifest.skills[0] + '/SKILL.md', Buffer.from(a.skillText))
        }
        files.set('plugin.json', Buffer.from(JSON.stringify(manifest, null, 2)))
        return c.plugins.stageDraft(files, c.signal, c.thread.projectId ?? undefined)
      }
    }
  ),
  define('plugin_validate', '静态检查草稿的清单、Schema、代码语法和 Skill。执行测试需审查后在授权环境进行。', { id: 'string' }, ['id'], {
    creator: true,
    async: true,
    execute: (c, a) => c.plugins?.validateDraft(a.id, c.thread.projectId)
  }),
  define(
    'plugin_source_read',
    '按版本槽位（version 推荐传 current | pending | previous，也兼容唯一匹配的 semver）和摘要读取插件中的指定源文件用于核查',
    { id: 'string', version: 'string', digest: 'string', path: 'string' },
    ['id', 'version', 'digest', 'path'],
    {
      creator: true,
      async: true,
      execute: (c, a) => {
        const plugin = c.plugins?.list().plugins.find(p => p.id === a.id)
        if (!plugin) fail('当前范围内没有该插件', 404)
        const { slot, pkg } = resolvePluginVersionSlot(plugin, a.version, a.digest)
        if (!pkg || (pkg.projectId ?? null) !== (c.thread.projectId ?? null)) fail('当前范围内没有该插件版本', 404)
        return c.plugins!.manage({ action: 'source', id: a.id, version: slot, digest: a.digest, path: a.path }, c.signal)
      }
    }
  ),
  define(
    'plugin_revise',
    '以已核对的 baseDigest 修改草稿，可在一次修订中更新、添加或移除多份文件',
    { id: 'string', baseDigest: 'string', files: 'array', remove: 'array', manifest: 'object' },
    ['id', 'baseDigest', 'files'],
    {
      creator: true,
      async: true,
      execute: (c, a) => {
        const plugin = c.plugins?.list().plugins.find(p => p.id === a.id)
        const pkg = plugin?.pending ?? plugin?.current
        if (!pkg || pkg.digest !== a.baseDigest || (pkg.projectId ?? null) !== (c.thread.projectId ?? null))
          fail('基准版本不在当前范围或已改变', 409)
        return c.plugins!.manage(
          { action: 'revise', id: a.id, baseDigest: a.baseDigest, files: a.files, remove: a.remove, manifest: a.manifest },
          c.signal
        )
      }
    }
  ),
  define(
    'plugin_review',
    '查看插件版本相对当前版本的差异、能力变化和版本摘要。version 推荐传 current | pending | previous（也可传唯一匹配的 semver 字符串）。',
    { id: 'string', version: 'string' },
    ['id', 'version'],
    {
      creator: true,
      async: true,
      execute: async (c, a) => {
        const plugin = c.plugins?.list().plugins.find(p => p.id === a.id)
        if (!plugin) fail('当前范围内没有该插件', 404)
        const { slot, pkg: target } = resolvePluginVersionSlot(plugin, a.version)
        if (!target || (target.projectId ?? null) !== (c.thread.projectId ?? null)) fail('当前范围内没有该插件版本', 404)
        return c.plugins!.manage({ action: 'review', id: a.id, version: slot }, c.signal)
      }
    }
  ),
  define(
    'plugin_activate',
    '启用已审查的插件版本。代码和网络能力需由用户在确认时分别授权',
    { id: 'string', digest: 'string' },
    ['id', 'digest'],
    {
      creator: true,
      confirm: true,
      async: true,
      execute: async (c, a) => {
        const plugin = c.plugins?.list().plugins.find(p => p.id === a.id)
        const target = plugin?.pending ?? plugin?.current
        if (!target || (target.projectId ?? null) !== (c.thread.projectId ?? null)) {
          fail('当前范围内没有可启用的插件版本', 404)
        }
        return c.plugins!.manage(
          {
            action: 'activate',
            id: a.id,
            digest: a.digest,
            trustCode: a.trustCode === true,
            allowNetwork: a.allowNetwork === true,
            expectedRevision: a.expectedPluginRevision
          },
          c.signal
        )
      }
    }
  ),
  define('plugin_runtime_test', '对已启用的插件运行其声明的连接测试并返回真实结果', { id: 'string', input: 'object' }, ['id', 'input'], {
    creator: true,
    confirm: true,
    async: true,
    execute: (c, a) => {
      const plugin = c.plugins?.list().plugins.find(p => p.id === a.id)
      if (!plugin?.current || !plugin.loaded || (plugin.current.projectId ?? null) !== c.thread.projectId)
        fail('此范围内没有运行中的插件', 409)
      return c.plugins!.manage({ action: 'test', id: a.id, digest: plugin.current.digest, input: a.input }, c.signal)
    }
  }),
  define(
    'plugin_switch',
    '停用插件或回滚到已审查的前一版本',
    { id: 'string', action: 'string', digest: 'string' },
    ['id', 'action', 'digest'],
    {
      creator: true,
      confirm: true,
      async: true,
      execute: (c, a) => {
        if (!['disable', 'rollback'].includes(a.action)) fail('请选择停用或回滚')
        const plugin = c.plugins?.list().plugins.find(p => p.id === a.id)
        const version = a.action === 'rollback' ? plugin?.previous : plugin?.current
        if (!version || version.digest !== a.digest || (version.projectId ?? null) !== c.thread.projectId)
          fail('此范围内没有可操作的插件版本', 409)
        return c.plugins!.manage(
          {
            action: a.action,
            id: a.id,
            digest: a.digest,
            trustCode: a.trustCode === true,
            allowNetwork: a.allowNetwork === true,
            expectedRevision: a.expectedPluginRevision
          },
          c.signal
        )
      }
    }
  ),
  define('web_archive', '把本轮实际读取的网页正文和来源归档至当前项目或个人资料', { id: 'string' }, ['id'], {
    group: 'homeContent',
    allowed: c => c.plugins?.tools.has('web__read') === true,
    confirm: true,
    execute: (c, a) => {
      const source = c.webSources?.get(a.id)
      if (!source?.body) fail('只可归档本轮实际读取的网页', 403)
      return home(
        c,
        'POST',
        '/submissions',
        {
          projectId: c.thread.projectId ?? undefined,
          source: { title: source.title, text: source.body, url: source.url, platform: '公开网页' },
          records: [
            {
              type: 'note',
              body: source.title,
              author: '网页资料',
              confirmation: 'unconfirmed',
              extra: { url: source.url, retrievedAt: source.retrievedAt, sourceType: 'web' }
            }
          ]
        },
        {},
        true
      )
    }
  })
]
