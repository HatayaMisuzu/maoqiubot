import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename } from 'node:path'
import { fail, required } from '../../db/primitives.ts'

const execFileAsync = promisify(execFile)
import { allowedRoot, localFiles } from '../files.ts'
import { localFilesEdit, localFilesSearch, processStructuredData } from '../data-tools.ts'
import { createDeliverable, listDeliverables, updateDeliverable, verifyDeliverableOnDisk } from '../../deliverables/index.ts'
import { convertDocument, readDocument } from '../../deliverables/documents.ts'
import {
  canShareDocuments,
  canShareScope,
  define,
  desktop,
  effectiveRoots,
  executorId,
  file,
  home,
  isSubbot,
  scopedDelivery,
  scopedTask,
  scopeId,
  type Tool
} from './shared.ts'

export const filesDataTools: Tool[] = [
  define('local_files_list', '列出授权资料目录内的文本文件和子目录', { root: 'integer', path: 'string' }, ['root'], {
    file: 'read',
    execute: (c, a) => file(c, a, 'list')
  }),
  define('local_files_read', '读取授权目录内的小型文本资料', { root: 'integer', path: 'string' }, ['root', 'path'], {
    file: 'read',
    execute: (c, a) => file(c, a, 'read')
  }),
  define(
    'local_files_write',
    '在写入许可的目录新建资料文本，不覆盖',
    { root: 'integer', path: 'string', body: 'string' },
    ['root', 'path', 'body'],
    { file: 'write', confirm: true, execute: (c, a) => file(c, a, 'write') }
  ),
  define('local_files_open', '在桌面打开已授权的文件夹或普通文本', { root: 'integer', path: 'string' }, ['root'], {
    file: 'read',
    group: 'desktop',
    confirm: true,
    async: true,
    execute: async (c, a) => {
      const d = desktop(c)
      const found = file(c, a, 'open')
      const error = await d.openPath(found.localPath!)
      if (error) fail('桌面系统无法打开目标文件', 409)
      return { opened: true, path: a.path ?? '' }
    }
  }),
  define(
    'local_files_reveal',
    '在资源管理器中定位并高亮显示已授权目录中的目标文件或文件夹（不执行文件）',
    { root: 'integer', path: 'string' },
    ['root'],
    {
      file: 'read',
      group: 'desktop',
      confirm: true,
      async: true,
      execute: async (c, a) => {
        const found = file(c, a, 'open')
        const localPath = found.localPath!
        if (process.platform === 'win32') {
          try {
            await execFileAsync('explorer.exe', ['/select,' + localPath], { timeout: 5000, windowsHide: true })
          } catch (e: any) {
            // explorer.exe often exits with code 1 even on success; only fail on ENOENT
            if (e?.code === 'ENOENT') fail('无法调用 Windows 资源管理器', 409)
          }
          return { revealed: true, path: a.path ?? '', platform: 'win32' }
        }
        const d = desktop(c)
        const error = await d.openPath(localPath)
        if (error) fail('桌面系统无法定位目标路径', 409)
        return { revealed: true, path: a.path ?? '', platform: process.platform }
      }
    }
  ),
  define('desktop_windows_list', '只读查询当前本机可见应用窗口标题与进程名，用于定位工作现场（不具备执行命令或键鼠控制权限）', {}, [], {
    group: 'desktop',
    allowed: c => c.actor === 'user',
    async: true,
    execute: async () => {
      if (process.platform !== 'win32') return { platform: process.platform, windows: [], note: '仅在 Windows 桌面环境支持窗口列表查询' }
      const psScript =
        "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 40 Id, ProcessName, MainWindowTitle | ConvertTo-Json -Compress"
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        timeout: 6000,
        windowsHide: true
      })
      const trimmed = stdout.trim()
      if (!trimmed) return { platform: 'win32', windows: [] }
      const parsed = JSON.parse(trimmed)
      const arr = Array.isArray(parsed) ? parsed : [parsed]
      return {
        platform: 'win32',
        windows: arr.map((w: any) => ({
          pid: Number(w.Id),
          processName: String(w.ProcessName || ''),
          title: String(w.MainWindowTitle || '')
        }))
      }
    }
  }),
  define('local_files_archive', '把已授权文本归档成毛球之家附件和来源', { root: 'integer', path: 'string' }, ['root', 'path'], {
    file: 'read',
    group: 'homeContent',
    confirm: true,
    execute: (c, a) => {
      const found = file(c, a, 'archive')
      const name = basename(a.path)
      const attached = home(
        c,
        'POST',
        '/attachments',
        {
          name,
          projectId: c.thread.projectId ?? undefined,
          contentType: 'text/plain',
          data: Buffer.from(found.text!, 'utf8').toString('base64')
        },
        {},
        true
      )
      const archived = home(
        c,
        'POST',
        '/submissions',
        {
          projectId: c.thread.projectId ?? undefined,
          source: { title: name, text: found.text, author: '小毛球', platform: '本机附件', attachmentIds: [attached.id] }
        },
        {},
        true
      )
      return { id: attached.id, sourceId: archived.sourceId, size: attached.size }
    }
  }),
  define(
    'local_files_search',
    '在授权可读目录中按文件名或正文检索文件。可选固定字符串或正则、行号和有限上下文。',
    { root: 'integer', path: 'string', query: 'string', limit: 'integer', mode: 'string', regex: 'boolean', context: 'integer' },
    ['root'],
    {
      file: 'read',
      async: true,
      execute: (c, a) => {
        const roots = effectiveRoots(c, 'read')
        const root = roots[a.root]
        if (!root) fail('没有授权该资料目录', 403)
        return localFilesSearch(allowedRoot(root, c.dir), a.path ?? '', a.query ?? '', a.limit ?? 30, {
          mode: a.mode,
          regex: a.regex,
          context: a.context,
          signal: c.signal,
          dataDir: c.dir
        })
      }
    }
  ),
  define(
    'local_files_edit',
    '在授权可写目录内对文本/数据文件进行原子局部替换（replace）、追加（append）或覆盖（overwrite）。',
    { root: 'integer', path: 'string', mode: 'string', find: 'string', replace: 'string', body: 'string', replaceAll: 'boolean' },
    ['root', 'path', 'mode'],
    {
      file: 'write',
      confirm: true,
      execute: (c, a) => {
        const roots = effectiveRoots(c, 'write')
        const root = roots[a.root]
        if (!root) fail('没有授权该可写目录', 403)
        return localFilesEdit(allowedRoot(root, c.dir), required(a.path, 'path'), {
          mode: a.mode as any,
          find: a.find,
          replace: a.replace,
          body: a.body,
          replaceAll: a.replaceAll === true
        })
      }
    }
  ),
  define(
    'data_process',
    '在进程内安全解析、筛选、排序、分组和汇总 CSV/TSV/JSON 结构化数据（支持直接传入 data 或从授权只读目录读取 root+path），无 shell 权限。',
    {
      format: 'string',
      data: 'string',
      root: 'integer',
      path: 'string',
      filter: 'object',
      groupBy: 'string',
      aggregate: 'object',
      sortBy: 'object',
      limit: 'integer'
    },
    [],
    {
      public: true,
      allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system',
      execute: (c, a) => {
        let raw = typeof a.data === 'string' ? a.data : ''
        let fmt = a.format as 'csv' | 'tsv' | 'json' | undefined
        if (!raw && a.path !== undefined) {
          const roots = effectiveRoots(c, 'read')
          const root = roots[a.root ?? 0]
          if (!root) fail('没有授权该资料目录', 403)
          const loaded = localFiles(allowedRoot(root, c.dir), required(a.path, 'path'), 'read') as any
          raw = String(loaded?.text ?? '')
          if (!fmt) {
            const lower = String(a.path).toLowerCase()
            fmt = lower.endsWith('.json') ? 'json' : lower.endsWith('.tsv') ? 'tsv' : 'csv'
          }
        }
        return processStructuredData({ ...a, format: fmt ?? 'csv', data: raw } as any)
      }
    }
  ),
  define(
    'document_read',
    '读取获准的文档。可指定附件、交付物，或授权目录编号和相对路径。通过 offset 和 limit 分页。',
    { attachmentId: 'string', deliverableId: 'string', root: 'integer', path: 'string', offset: 'integer', limit: 'integer' },
    [],
    {
      allowed: canShareDocuments,
      async: true,
      execute: (c, a) =>
        readDocument(c.db, c.dir, a, {
          projectId: scopeId(c),
          botId: executorId(c),
          attachmentIds: c.attachmentIds,
          readRoots: effectiveRoots(c, 'read'),
          signal: c.signal
        })
    }
  ),
  define(
    'document_convert',
    '将获准的文档转换为指定格式的受控附件并校验产物。可指定附件、交付物，或授权目录编号和相对路径。',
    { attachmentId: 'string', deliverableId: 'string', root: 'integer', path: 'string', format: 'string', title: 'string' },
    ['format'],
    {
      allowed: canShareDocuments,
      async: true,
      execute: (c, a) =>
        convertDocument(c.db, c.dir, a, {
          projectId: scopeId(c),
          botId: executorId(c),
          attachmentIds: c.attachmentIds,
          readRoots: effectiveRoots(c, 'read'),
          taskId: c.principal?.taskId ?? c.thread.taskId ?? null,
          runId: c.principal?.runId ?? null,
          signal: c.signal
        })
    }
  ),
  define(
    'deliverable_create',
    '生成真实并经过结构校验的交付文件（md/docx/pdf/xlsx），归档为受控附件并可选写入授权目录。',
    {
      format: 'string',
      title: 'string',
      filename: 'string',
      content: 'string',
      sheets: 'array',
      sourceRefs: 'array',
      taskId: 'string',
      localPath: 'string',
      writeRootIndex: 'integer'
    },
    ['format', 'title'],
    {
      allowed: c => c.actor === 'user' || c.actor === 'subbot' || c.actor === 'system',
      confirm: a => Boolean(a.localPath),
      execute: (c, a) => {
        if (a.taskId !== undefined) {
          const task = scopedTask(c, required(a.taskId, '任务 ID'))
          if (c.principal?.runId && task.id !== c.principal?.taskId) fail('交付物只能关联当前运行对应的任务', 403)
        }
        return createDeliverable(c.db, c.dir, a, {
          botId: executorId(c),
          projectId: c.thread.projectId ?? null,
          taskId: a.taskId ?? c.principal?.taskId ?? c.thread.taskId ?? null,
          runId: c.principal?.runId ?? null,
          authorizedWriteRoots: effectiveRoots(c, 'write')
        })
      }
    }
  ),
  define(
    'deliverable_update',
    '基于版本校验更新已有交付物（支持 expectedVersion 乐观锁防止多 Bot 互相覆盖）。',
    {
      id: 'string',
      expectedVersion: 'integer',
      title: 'string',
      filename: 'string',
      content: 'string',
      sheets: 'array',
      sourceRefs: 'array',
      localPath: 'string',
      writeRootIndex: 'integer',
      patches: 'array',
      restoreVersion: 'integer'
    },
    ['id'],
    {
      allowed: canShareDocuments,
      confirm: a => Boolean(a.localPath),
      execute: (c, a) => {
        const item = scopedDelivery(c, required(a.id, '交付物 ID'))
        return updateDeliverable(c.db, c.dir, item.id, a, {
          botId: executorId(c),
          projectId: c.thread.projectId ?? null,
          authorizedWriteRoots: effectiveRoots(c, 'write')
        })
      }
    }
  ),
  define(
    'deliverable_verify',
    '重新从磁盘和附件读取交付物，校验哈希、格式结构及可读内容。compact 只返回校验摘要。',
    { id: 'string', compact: 'boolean' },
    ['id'],
    {
      public: true,
      allowed: c => canShareScope(c) && c.model?.shareAttachments !== false,
      execute: (c, a) => {
        const item = scopedDelivery(c, required(a.id, '交付物 ID'))
        const verified = verifyDeliverableOnDisk(c.db, c.dir, item.id)
        return a.compact === true
          ? { id: item.id, ok: verified.ok, sha256: verified.liveVerification.sha256, bytes: verified.liveVerification.bytes }
          : verified
      }
    }
  ),
  define(
    'deliverable_list',
    '列出当前范围或任务已生成的交付物及校验状态。compact 只返回标识、标题、格式和状态。',
    { taskId: 'string', limit: 'integer', compact: 'boolean' },
    [],
    {
      public: true,
      allowed: c => canShareScope(c) && c.model?.shareAttachments !== false,
      execute: (c, a) => {
        if (a.taskId !== undefined) scopedTask(c, required(a.taskId, '任务 ID'))
        const items = listDeliverables(c.db, {
          projectId: scopeId(c),
          hasProjectFilter: true,
          taskId: a.taskId,
          botId: scopeId(c) === null && isSubbot(c) ? c.principal?.executorId : undefined,
          limit: a.limit
        })
        return { items: a.compact === true ? items.map(({ id, title, format, status }) => ({ id, title, format, status })) : items }
      }
    }
  )
]
