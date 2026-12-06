import type { DatabaseSync } from 'node:sqlite'
import { one, transaction } from '../db/primitives.ts'
import { control, createThread, sendInput } from '../tasks/index.ts'

export type InferenceProbeInput = {
  instanceId: string
  providerId?: string | null
  modelId?: string | null
  reasoningEffort?: string | null
}

export async function runAgentInferenceProbe(
  db: DatabaseSync,
  dataDir: string,
  input: InferenceProbeInput,
  hooks: { flushNodes: () => void; broadcast: () => void }
) {
  const { instanceId, providerId, modelId, reasoningEffort } = input
  const inst = one(db, 'SELECT * FROM instances WHERE id=?', instanceId)
  if (!inst || !inst.online) {
    return { ok: false, errorCode: 'INSTANCE_OFFLINE', message: '实例当前离线，无法执行真实推理探测。' }
  }
  let probeThread: any = null
  let probeRunId: string | null = null
  try {
    probeThread = transaction(db, () =>
      createThread(db, dataDir, {
        instanceId,
        projectId: null,
        title: '[探测] 模型推理验证',
        source: 'direct',
        ...(modelId ? { modelId, allowManualModel: true } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(providerId ? { providerId } : {}),
        selectionScope: 'run'
      })
    )
    const dispatched = transaction(db, () =>
      sendInput(db, dataDir, probeThread, {
        text: '请仅回复 OK，不要调用任何工具、不要修改任何文件或执行命令。'
      })
    )
    probeRunId = String((dispatched as any).runId || '')
    if (!probeRunId) {
      return { ok: false, errorCode: 'PROBE_DISPATCH_FAILED', message: '探测任务未能建立运行回执。' }
    }
    hooks.flushNodes()
    hooks.broadcast()

    const deadline = Date.now() + 30_000
    let finalStatus = 'queued'
    while (Date.now() < deadline && db.isOpen) {
      const row = one(db, 'SELECT status FROM runs WHERE id=?', probeRunId)
      finalStatus = String(row?.status || 'failed')
      if (['completed', 'failed', 'cancelled', 'blocked', 'uncertain'].includes(finalStatus)) break
      await new Promise(r => setTimeout(r, 80))
    }

    if (!['completed', 'failed', 'cancelled', 'blocked', 'uncertain'].includes(finalStatus)) {
      try {
        transaction(db, () => control(db, dataDir, probeRunId!, { kind: 'cancel' }))
        hooks.flushNodes()
      } catch {}
      return { ok: false, errorCode: 'PROBE_TIMEOUT', message: '真实推理探测等待超时（30 秒），已尝试取消本次探测。' }
    }

    const tm = one(db, 'SELECT current,currentEffort,effectiveSource FROM thread_models WHERE threadId=?', probeThread.id)
    const errMsg = one(db, "SELECT text FROM messages WHERE threadId=? AND kind='error' ORDER BY rowid DESC LIMIT 1", probeThread.id)
    const replyMsg = one(db, "SELECT text FROM messages WHERE threadId=? AND role='assistant' AND kind='text' ORDER BY rowid DESC LIMIT 1", probeThread.id)
    const effectiveModel = tm?.current ? String(tm.current) : null
    const effectiveEffort = tm?.currentEffort ? String(tm.currentEffort) : null
    const source = tm?.effectiveSource ? String(tm.effectiveSource) : null
    const rerouted = source === 'rerouted' || Boolean(effectiveModel && modelId && effectiveModel !== modelId)
    const modelConfirmed = Boolean(effectiveModel && (source === 'native_confirmed' || source === 'model_confirmed' || source === 'rerouted'))
    const effortConfirmed = Boolean(reasoningEffort && effectiveEffort === reasoningEffort && (source === 'native_confirmed' || source === 'effort_confirmed'))

    if (finalStatus !== 'completed') {
      return {
        ok: false,
        errorCode: `PROBE_${finalStatus.toUpperCase()}`,
        message: errMsg?.text ? String(errMsg.text) : `探测运行终态为 ${finalStatus}。`,
        effectiveModel,
        effectiveEffort,
        providerConfirmed: false,
        modelConfirmed,
        effortConfirmed,
        rerouted
      }
    }
    return {
      ok: true,
      message: `真实 Agent 推理探测完成${replyMsg?.text ? `（回执摘要：${String(replyMsg.text).slice(0, 60)}）` : ''}。`,
      effectiveModel,
      effectiveEffort,
      providerConfirmed: true,
      modelConfirmed,
      effortConfirmed,
      rerouted
    }
  } catch (e) {
    return {
      ok: false,
      errorCode: 'PROBE_ERROR',
      message: `真实推理探测失败：${(e as Error).message}`
    }
  } finally {
    if (probeThread?.id && db.isOpen) {
      try {
        db.prepare("UPDATE threads SET state='archived' WHERE id=?").run(probeThread.id)
      } catch {}
    }
  }
}
