import type { DatabaseSync } from 'node:sqlite'
import { workboardAction } from '../workbench/workboard.ts'
import { modelHubAction, recordHubVerifiedRun } from '../workbench/model-hub.ts'
import { subbotRoleAction } from '../workbench/roles.ts'
import { homeApi } from '../home/index.ts'
import { exportHomeArchive } from '../home/export.ts'
import { id, required, changed, fail, one, must, unpack } from '../db/primitives.ts'
import { createThread, draftDelegate, delegate, sendInput, control, reconcileRun, reportCommunication, taskCommunications, getThread, latestRun, message, messages, messagePage, hasRunArtifacts, taskView, reviewDelivery, modelView, selectModel, prepareModels, importNativeSession, manageCoordination } from '../tasks/index.ts'
import { hash,secret } from './auth.ts'
import { persona, savePersona } from '../chat/persona.ts'
import { modelSettings, updateModelSettings } from '../chat/model-settings.ts'
import { chatPolicy, migrateLegacyChatPolicy, rollbackLegacyChatPolicy, saveChatPolicy } from '../chat/policy.ts'
import { resumeProject, stopScopeWork } from '../tasks/stop-scope.ts'
import { pendingChat, resolveOperation } from '../chat/approval.ts'
import { budgetOverride, continueBudget } from '../chat/budget.ts'
import { inspectProjectWorkspace, projectWorkspaces } from '../tasks/workspaces.ts'
import { dailyAction, listDaily } from '../chat/daily.ts'
import { memoryCandidates, reviewMemory } from '../chat/memory.ts'
import { listThreads, mainThread, threadLifecycle, threadImpact, shareThread, createExplicitHandoff, exportThread } from '../sessions.ts'
import { botSettings, listBots, registerApiBot, saveBotSettings } from '../tasks/bots.ts'
import { contextSettings, saveContextSettings } from '../context/settings.ts'
import { contextStatus } from '../context/compaction.ts'
import { dreamingStatus } from '../context/dreaming.ts'
import { cancelSchedule, createSchedule, deleteSchedule, getSchedule, listOccurrences, listSchedules, listUnifiedAutomations, pauseSchedule, resumeSchedule, updateSchedule } from '../automation/index.ts'
import { listConditionCheckers } from '../automation/checkers.ts'
import { createGoal, releaseGoal, deleteGoal, getGoal, listGoals, pauseGoal, resumeGoal, stopGoal, updateGoal } from '../goals/index.ts'
import { listGoalHandoffs } from '../goals/handoff.ts'
import {
  concludeLowRiskTrial, createOptimizationProposal, diagnoseWorkbench,
  dismissOptimizationProposal, latestDiagnostic, listOptimizations,
  revertOptimizationProposal, startLowRiskTrial, unifiedWorkbenchConfig, updateModelSafeParams
} from '../self-improve/index.ts'
import { advanceExperienceStage, getExperience, listExperiences, publishExperienceToProject, recordExperience, recordExperienceAdoption } from '../self-improve/experience.ts'
import {
  createSubbot, getSubbot, isInternalBotInstance, isSubbotId, listSubbots,
  onModelConfigChangedForSubbots, subbotImpact, subbotLifecycle, updateSubbot
} from '../subbots/index.ts'
import { forgetBotMemory, listBotMemories, saveBotMemory, updateBotMemory } from '../subbots/memories.ts'
import { createProjectSpec, getProjectSpec, listProjectSpecs, updateProjectSpec } from '../subbots/specs.ts'
import {
  addTeamMember, createTeam, getTaskDependencies, getTeam, listBotMessages, listTeams,
  removeTeamMember, sendBotMessage, setTaskDependencies, supervisionOverview, updateTeam
} from '../subbots/teams.ts'
import {
  createDeliverable, getDeliverable, listDeliverables, readDeliverableContent,
  updateDeliverable, verifyDeliverableOnDisk
} from '../deliverables/index.ts'

export function route(db:DatabaseSync,ctx:any){
  const {method,path,body:b,dataDir,principal,localRequest,query,plugins,nowMs}=ctx
  const [,area,key,sub,tail]=path.split('/')
  if(['workboard','model-hub','workbench-features','subbot-roles'].includes(area)){
    if(!principal.owner||!localRequest)fail('工作台管理限本机所有者',403)
    if(path==='/workbench-features'&&method==='GET')return {
      workboard:plugins?.hasFeature('workboard')??false, modelHub:plugins?.hasFeature('model-hub')??false
    }
    if(area==='workboard'&&method==='POST')return workboardAction(db,dataDir,plugins,required(b.threadId,'主聊话题'),b,'owner')
    if(area==='subbot-roles'&&method==='POST')return subbotRoleAction(db,dataDir,plugins,required(b.threadId,'主聊话题'),b,'owner')
    if(area==='model-hub'&&method==='POST'){
      const projectId=b.projectId?required(b.projectId,'项目'):null
      if(projectId)must(db,'SELECT id FROM projects WHERE id=?',projectId)
      if(b.action==='verify_run'){
        if(!plugins?.hasFeature('model-hub'))fail('请启用模型资源中心',409)
        return recordHubVerifiedRun(db,dataDir,required(b.runId,'运行 ID'),plugins)
      }
      return modelHubAction(db,dataDir,plugins,projectId,b,undefined,nowMs)
    }
  }
  if(area==='runs'&&key&&sub==='communication'&&method==='POST'){
    if(principal.communicationOnly&&principal.id==='run:'+key+':communication')
      return reportCommunication(db,dataDir,key,undefined,b)
    if(!principal.runPermission||principal.id!=='run:'+key)fail('仅本运行的工作 Bot 可提交此通信',403)
    return reportCommunication(db,dataDir,key,principal.projects[0],b)
  }
  if(principal.communicationOnly)fail('此运行令牌仅允许提交本任务通信',403)
  if(area==='projects'&&key&&sub==='lifecycle'&&method==='POST'){
    if(!principal.owner||!localRequest)fail('项目暂停、封存和恢复限本机所有者',403)
    if(b.action==='resume')return resumeProject(db,dataDir,key,{plugins,nowMs,pausedAt:b.pausedAt,reviewedOccurrences:b.reviewedOccurrences})
    if(!['pause','archive'].includes(b.action))fail('无效的项目操作')
    const input={projectId:key,mode:b.action,reason:b.reason}
    return ctx.stopScopedWork ? ctx.stopScopedWork(input) : stopScopeWork(db,dataDir,input)
  }
  if(area==='projects'&&key&&sub==='workspaces'){
    if(!principal.owner)fail('仅所有者可配置执行工作区',403)
    if(method==='GET'&&tail){
      if(!localRequest)fail('工作区核对限本机所有者',403)
      return inspectProjectWorkspace(db,key,tail)
    }
    if(['GET','POST','DELETE'].includes(method))return projectWorkspaces(db,key,method,b)
  }
  if(area==='projects'&&key&&sub==='specs'){
    if(method==='GET'){
      if(!principal.owner && !principal.projects.includes(key))fail('缺少该项目权限',403)
      return {items:listProjectSpecs(db,key,{includeArchived:query.get('includeArchived')==='1'})}
    }
    if(!principal.owner)fail('项目规范限所有者维护',403)
    if(method==='POST'){
      if(!localRequest)fail('创建项目规范限本机所有者',403)
      return createProjectSpec(db,key,b,{author:'owner',sourceKind:'owner'})
    }
  }
  if(area==='projects'&&key&&sub==='experiences'&&method==='GET'){
    if(!principal.owner && !principal.projects.includes(key))fail('缺少该项目权限',403)
    const stages=query.get('stages')?query.get('stages')!.split(',').filter(Boolean) as any:undefined
    return {items:listExperiences(db,{projectId:key,includeGlobal:query.get('includeGlobal')!=='0',stages,query:query.get('q')??undefined,limit:Number(query.get('limit')??40)})}
  }
  if(path==='/home/export'&&method==='GET'){
    const pid=query.get('projectId')||null
    const scopeParam=query.get('scope') as any
    return exportHomeArchive(db,dataDir,principal,{
      projectId:pid,
      scope:scopeParam && ['personal','project','all'].includes(scopeParam)?scopeParam:undefined,
      includeHistory:query.get('includeHistory')!=='0'
    })
  }
  if(['projects','spaces','collections','modules','records','sources','attachments','submissions','search'].includes(area)){
    const result=homeApi(db,ctx)
    if(result!==undefined){
      if(method!=='GET' && b.mode!=='preview')changed(db,'home',{path,projectId:b.projectId??(area==='projects'?key:null)})
      return result
    }
  }
  if(!principal.owner)fail('此授权仅允许访问指定项目资料',403)
  if(path==='/events/latest'&&method==='GET')return {cursor:one(db,'SELECT COALESCE(MAX(cursor),0) c FROM events').c}
  if(path==='/chat/memory-candidates'&&['GET','POST'].includes(method)){
    if(!localRequest)fail('记忆候选限本机所有者',403)
    const thread=getThread(db,required(method==='GET'?query.get('threadId'):b.threadId,'话题 ID'))
    if(thread.instanceId!=='main')fail('请选择主聊话题')
    return method==='GET'?{items:memoryCandidates(db,thread)}:reviewMemory(db,dataDir,thread,b)
  }
  if(path==='/chat/daily'&&['GET','POST'].includes(method)){
    if(!localRequest)fail('事项管理限本机所有者',403)
    const thread=getThread(db,required(method==='GET'?query.get('threadId'):b.threadId,'话题 ID'))
    if(thread.instanceId!=='main')fail('请选择主聊话题')
    return method==='GET'?{items:listDaily(db,thread.projectId)}:dailyAction(db,thread,b)
  }
  if(path==='/chat/persona' && ['GET','POST'].includes(method)){
    if(!localRequest)fail('主聊人格限本机配置',403)
    return method==='GET'?persona(dataDir):savePersona(dataDir,b)
  }
  if(path==='/context/settings'&&['GET','POST'].includes(method)){
    if(!localRequest)fail('上下文设置限本机所有者',403)
    if(method==='GET')return contextSettings(dataDir)
    const saved=saveContextSettings(dataDir,b,{
      summarizers:plugins?.summarizers?.().map((s:any)=>s.id),
      embeddings:plugins?.embeddingProviders?.().map((e:any)=>e.id)
    })
    changed(db,'context',{action:'settings'})
    return saved
  }
  if(path==='/context/dreaming'&&method==='GET'){
    if(!localRequest)fail('后台记忆整理状态限本机所有者',403)
    return dreamingStatus(db,dataDir)
  }
  if(area==='workbench'){
    if(!localRequest)fail('工作台自优化与统一配置限本机所有者',403)
    if(path==='/workbench/config'&&method==='GET'){
      return unifiedWorkbenchConfig(db,dataDir,{
        scope:query.get('scope')??'all',
        threadId:query.get('threadId')||null,
        plugins,
        desktopStatus:ctx.desktopStatus
      })
    }
    if(path==='/workbench/config'&&method==='PATCH'){
      const applied:string[]=[]
      if(b.context&&typeof b.context==='object'){
        saveContextSettings(dataDir,b.context,{
          summarizers:plugins?.summarizers?.().map((s:any)=>s.id),
          embeddings:plugins?.embeddingProviders?.().map((e:any)=>e.id)
        })
        changed(db,'context',{action:'settings'})
        applied.push('context')
      }
      if(b.policy&&typeof b.policy==='object'){
        saveChatPolicy(dataDir,b.policy)
        applied.push('policy')
      }
      if(b.persona&&typeof b.persona==='object'){
        savePersona(dataDir,b.persona)
        applied.push('persona')
      }
      if(typeof b.modelSelect==='string'&&b.modelSelect.trim()){
        updateModelSettings(dataDir,{action:'select',id:b.modelSelect.trim()},plugins?.providers())
        onModelConfigChangedForSubbots(db,dataDir,plugins)
        changed(db,'instance',{})
        applied.push('modelSelect')
      }
      if(b.modelParams&&typeof b.modelParams==='object'){
        const mid=required(b.modelParams.modelId??b.modelParams.id,'modelId')
        updateModelSafeParams(dataDir,mid,b.modelParams.params??b.modelParams,plugins)
        onModelConfigChangedForSubbots(db,dataDir,plugins)
        changed(db,'instance',{})
        applied.push('modelParams')
      }
      if(b.botSettings&&typeof b.botSettings==='object'){
        const iid=required(b.botSettings.instanceId,'instanceId')
        if(iid==='main')fail('请通过主聊配置调整毛球自身设置')
        if(isSubbotId(db,iid))fail('小毛球请通过 /subbots 接口管理',409)
        saveBotSettings(db,iid,b.botSettings.settings??b.botSettings)
        changed(db,'instance',{instanceId:iid})
        applied.push('botSettings')
      }
      if(!applied.length)fail('请至少指定一项要更新的配置（context/policy/persona/modelSelect/modelParams/botSettings）')
      return {applied,config:unifiedWorkbenchConfig(db,dataDir,{scope:'all',plugins,desktopStatus:ctx.desktopStatus})}
    }
    if(path==='/workbench/diagnostics'&&method==='GET'){
      return {
        latest:latestDiagnostic(db),
        optimizations:listOptimizations(db,{status:'all',limit:40})
      }
    }
    if(path==='/workbench/diagnostics'&&method==='POST'){
      return diagnoseWorkbench(db,dataDir,{
        threadId:typeof b.threadId==='string'?b.threadId:null,
        plugins,
        recordProposals:b.recordProposals!==false
      })
    }
    if(path==='/workbench/optimizations'&&method==='GET'){
      return {items:listOptimizations(db,{status:(query.get('status') as any)||'all',limit:Number(query.get('limit')??40)})}
    }
    if(path==='/workbench/optimizations'&&method==='POST'){
      return createOptimizationProposal(db,{...b,source:b.source??'user'})
    }
    if(key==='optimizations'&&sub){
      if(tail==='dismiss'&&method==='POST')return dismissOptimizationProposal(db,sub)
      if(tail==='revert'&&method==='POST')return revertOptimizationProposal(db,dataDir,sub,{plugins})
      if(tail==='trial-start'&&method==='POST')return startLowRiskTrial(db,dataDir,sub,{baselineMetrics:b.baselineMetrics,plugins})
      if(tail==='trial-conclude'&&method==='POST'){
        if(typeof b.improved!=='boolean')fail('请提供试用对比结果 improved')
        return concludeLowRiskTrial(db,dataDir,sub,{improved:b.improved,afterMetrics:b.afterMetrics,reason:b.reason,plugins})
      }
    }
    if(path==='/workbench/experiences'&&method==='GET'){
      const pid=query.get('projectId')||null
      const stages=query.get('stages')?query.get('stages')!.split(',').filter(Boolean) as any:undefined
      return {items:listExperiences(db,{projectId:pid,includeGlobal:query.get('includeGlobal')!=='0',stages,query:query.get('q')??undefined,limit:Number(query.get('limit')??40)})}
    }
    if(path==='/workbench/experiences'&&method==='POST'){
      return recordExperience(db,{...b})
    }
    if(key==='experiences'&&sub){
      if(!tail&&method==='GET')return getExperience(db,sub)
      if(tail==='advance'&&method==='POST')return advanceExperienceStage(db,sub,{...b})
      if(tail==='publish'&&method==='POST')return publishExperienceToProject(db,sub,{...b,author:'owner',confirmedByOwner:b.confirmedByOwner!==false})
      if(tail==='adoption'&&method==='POST')return recordExperienceAdoption(db,sub,{...b})
    }
  }
  if(area==='automations'){
    if(!localRequest)fail('自动任务中心限本机所有者',403)
    if(path==='/automations'&&method==='GET'){
      const hasProject=query.has('projectId')
      const pid=query.get('projectId')||null
      return {...listUnifiedAutomations(db,pid,hasProject),checkers:listConditionCheckers(plugins)}
    }
    if(path==='/automations/checkers'&&method==='GET')return {items:listConditionCheckers(plugins)}
    if(path==='/automations/schedules'&&method==='GET'){
      return {items:listSchedules(db,{projectId:query.get('projectId')||null,hasProjectFilter:query.has('projectId'),state:query.get('state')??undefined})}
    }
    if(path==='/automations/schedules'&&method==='POST'){
      return createSchedule(db,dataDir,b,{nowMs,plugins})
    }
    if(key==='schedules'&&sub){
      if(!tail&&method==='GET')return getSchedule(db,sub)
      if(!tail&&method==='PATCH')return updateSchedule(db,sub,b,{nowMs,dir:dataDir,plugins})
      if(!tail&&method==='DELETE')return deleteSchedule(db,sub,b.confirm===true||query.get('confirm')==='1')
      if(tail==='pause'&&method==='POST')return pauseSchedule(db,sub,b.expectedRevision,b.reason)
      if(tail==='resume'&&method==='POST')return resumeSchedule(db,sub,b.expectedRevision,nowMs,{dir:dataDir,plugins})
      if(tail==='cancel'&&method==='POST')return cancelSchedule(db,sub,{expectedRevision:b.expectedRevision,cancelActiveRun:b.cancelActiveRun!==false})
      if(tail==='occurrences'&&method==='GET')return listOccurrences(db,sub,Number(query.get('limit')??30),Number(query.get('offset')??0))
    }
  }
  if(area==='goals'){
    if(!localRequest)fail('持续目标限本机所有者',403)
    if(path==='/goals'&&method==='GET'){
      return {items:listGoals(db,{projectId:query.get('projectId')||null,hasProjectFilter:query.has('projectId'),status:query.get('status')??undefined})}
    }
    if(path==='/goals'&&method==='POST')return createGoal(db,dataDir,b,{nowMs,plugins})
    if(key){
      if(!sub&&method==='GET')return getGoal(db,key)
      if(!sub&&method==='PATCH')return updateGoal(db,key,b,{nowMs})
      if(!sub&&method==='DELETE')return deleteGoal(db,key,b.confirm===true||query.get('confirm')==='1')
      if(sub==='release'&&method==='POST')return releaseGoal(db,key,b.expectedRevision)
      if(sub==='pause'&&method==='POST')return pauseGoal(db,key,b.expectedRevision,b.reason)
      if(sub==='resume'&&method==='POST')return resumeGoal(db,key,b.expectedRevision,nowMs,{dir:dataDir,plugins})
      if(sub==='stop'&&method==='POST')return stopGoal(db,key,b.expectedRevision,b.reason)
      if(sub==='handoffs'&&method==='GET')return {items:listGoalHandoffs(db,key,Number(query.get('limit')??20))}
    }
  }
  if(area==='subbots'){
    if(!localRequest)fail('小毛球管理限本机所有者',403)
    if(path==='/subbots'&&method==='GET'){
      return {items:listSubbots(db,dataDir,{
        includeArchived:query.get('includeArchived')!=='0',
        includeDeleted:query.get('includeDeleted')==='1',
        projectId:query.get('projectId')||undefined,
        plugins
      })}
    }
    if(path==='/subbots'&&method==='POST')return createSubbot(db,dataDir,b,{actor:'owner',plugins})
    if(key){
      if(!sub&&method==='GET')return getSubbot(db,dataDir,key,plugins)
      if(!sub&&method==='PATCH')return updateSubbot(db,dataDir,key,b,{plugins})
      if(sub==='impact'&&method==='GET')return subbotImpact(db,key)
      if(sub==='lifecycle'&&method==='POST')return subbotLifecycle(db,dataDir,key,b,{actor:'owner'})
      if(sub==='memories'){
        if(!tail&&method==='GET')return {items:listBotMemories(db,key,{
          projectId:query.get('projectId')||null,
          hasProjectFilter:query.has('projectId'),
          query:query.get('q')||undefined
        })}
        if(!tail&&method==='POST')return saveBotMemory(db,key,b,{projectId:b.projectId??null})
        if(tail&&method==='PATCH')return updateBotMemory(db,key,tail,b,b.projectId)
        if(tail&&method==='DELETE')return forgetBotMemory(db,key,tail,b.expectedRevision,b.projectId)
      }
    }
  }
  if(area==='teams'){
    if(!localRequest)fail('协作小组管理限本机所有者',403)
    if(path==='/teams'&&method==='GET')return {items:listTeams(db,{projectId:query.get('projectId')||undefined,includeArchived:query.get('includeArchived')==='1'})}
    if(path==='/teams'&&method==='POST')return createTeam(db,b,{actor:'owner'})
    if(key){
      if(!sub&&method==='GET')return getTeam(db,key)
      if(!sub&&method==='PATCH')return updateTeam(db,key,b)
      if(sub==='members'&&!tail&&method==='POST')return addTeamMember(db,key,b)
      if(sub==='members'&&tail&&method==='DELETE')return removeTeamMember(db,key,tail)
    }
  }
  if(area==='specs'&&key&&!sub){
    if(method==='GET')return getProjectSpec(db,key,query.get('revisions')!=='0')
    if(method==='PATCH'){
      if(!localRequest)fail('修改项目规范限本机所有者',403)
      return updateProjectSpec(db,key,b,{author:'owner',sourceKind:'owner'})
    }
  }
  if(path==='/bot-messages'){
    if(!localRequest)fail('Bot 协作消息限本机所有者',403)
    if(method==='GET')return {items:listBotMessages(db,{
      projectId:query.get('projectId')||undefined,
      taskId:query.get('taskId')||undefined,
      teamId:query.get('teamId')||undefined,
      botId:query.get('botId')||undefined,
      limit:query.has('limit')?Number(query.get('limit')):undefined
    })}
    if(method==='POST')return sendBotMessage(db,b,{id:'owner',kind:'owner'},{onWakeSubbot:ctx.onWakeSubbot})
  }
  if(path==='/supervision'&&method==='GET'){
    if(!localRequest)fail('监督总览限本机所有者',403)
    return supervisionOverview(db,query.get('projectId')||undefined)
  }
  if(area==='deliverables'){
    if(!localRequest)fail('交付物管理限本机所有者',403)
    if(path==='/deliverables'&&method==='GET')return {items:listDeliverables(db,{
      projectId:query.get('projectId')||null,
      hasProjectFilter:query.has('projectId'),
      taskId:query.get('taskId')||undefined,
      format:query.get('format')||undefined,
      limit:query.has('limit')?Number(query.get('limit')):undefined
    })}
    if(path==='/deliverables'&&method==='POST')return createDeliverable(db,dataDir,b,{
      botId:b.botId||'main',projectId:b.projectId??null,taskId:b.taskId??null,authorizedWriteRoots:chatPolicy(dataDir).writeRoots
    })
    if(key){
      if(!sub&&method==='GET')return query.get('content')==='1'
        ?readDeliverableContent(db,dataDir,key,query.has('version')?Number(query.get('version')):undefined)
        :getDeliverable(db,key)
      if(!sub&&method==='PATCH')return updateDeliverable(db,dataDir,key,b,{
        botId:b.botId||'main',projectId:b.projectId??null,ownerGlobal:true,authorizedWriteRoots:chatPolicy(dataDir).writeRoots
      })
      if(sub==='verify'&&method==='POST')return verifyDeliverableOnDisk(db,dataDir,key)
    }
  }
  if(['/chat/models','/chat/policy'].includes(path)&&['GET','POST'].includes(method)){
    if(!localRequest)fail('主聊配置限本机所有者操作',403)
    if(path==='/chat/models'){
      if(method==='GET')return modelSettings(dataDir,plugins?.providers())
      const updated=updateModelSettings(dataDir,b,plugins?.providers())
      onModelConfigChangedForSubbots(db,dataDir,plugins)
      changed(db,'instance',{})
      return updated
    }
    return method==='GET'?chatPolicy(dataDir):saveChatPolicy(dataDir,b)
  }
  if(path==='/chat/policy/migrate'&&method==='POST'){
    if(!localRequest)fail('策略迁移限本机所有者',403)
    return migrateLegacyChatPolicy(dataDir)
  }
  if(path==='/chat/policy/rollback'&&method==='POST'){
    if(!localRequest)fail('策略回退限本机所有者',403)
    return rollbackLegacyChatPolicy(dataDir)
  }
  if(path==='/work/stop'&&method==='POST'){
    if(!localRequest)fail('停止工作范围限本机所有者',403)
    const input = {
      projectId:b.projectId??null,
      goalId:b.goalId??null,
      taskId:b.taskId??null,
      runId:b.runId??null,
      scheduleId:b.scheduleId??null,
      mode:b.mode==='pause'?'pause' as const:'stop' as const,
      reason:typeof b.reason==='string'?b.reason:undefined
    }
    return ctx.stopScopedWork ? ctx.stopScopedWork(input) : stopScopeWork(db,dataDir,input)
  }
  if(path==='/chat/approve'&&method==='POST'){
    if(!localRequest)fail('操作确认限本机',403)
    return resolveOperation(db,b,dataDir)
  }
  if(path==='/chat/continue'&&method==='POST'){
    if(!localRequest)fail('预算续行限本机所有者',403)
    return continueBudget(db,dataDir,required(b.messageId,'messageId'),b.hardLimit)
  }
  if(path==='/chat/cancel'&&method==='POST'){
    if(!localRequest)fail('主聊控制限本机',403)
    const job=must(db,"SELECT * FROM chat_jobs WHERE messageId=? AND status IN ('queued','working','awaiting_approval','budget_paused')",required(b.messageId,'messageId'))
    db.prepare("UPDATE chat_jobs SET status='cancelled',operation=NULL WHERE id=?").run(job.id)
    const prior=one(db,`SELECT 1 FROM messages WHERE threadId=? AND kind='tool'
      AND json_extract(data,'$.replyTo')=? AND json_extract(data,'$.ok')=1`,job.threadId,job.messageId)
    message(db,job.threadId,'system','activity',prior?'已停止主聊生成。请查看本轮已执行的工具操作。':'已取消主聊生成。',{replyTo:job.messageId})
    changed(db,'chat',{threadId:job.threadId,messageId:job.messageId,status:'cancelled'})
    return {jobId:job.id,kind:job.kind,messageId:job.messageId,status:'cancelled'}
  }
  function executionAccess(instanceId:string){
    const adapter=one(db,'SELECT adapterKey FROM instances WHERE id=?',instanceId)?.adapterKey
    if(!localRequest && (adapter==='codex'||instanceId==='main'||adapter==='subbot'))fail('个人 ChatGPT 登录与本机小毛球只支持同机使用工作台',403)
  }
  if(area==='instances'&&key&&sub==='sessions'&&method==='POST'){
    if(!localRequest)fail('外部会话导入限本机所有者',403)
    return importNativeSession(db,dataDir,key,b)
  }
  if(path==='/grants'&&method==='POST'){
    const projectId=required(b.projectId,'projectId')
    must(db,'SELECT id FROM projects WHERE id=?',projectId)
    const token=secret(),key=id()
    const days=b.expiresInDays??30
    if(!Number.isInteger(days)||days<1||days>365)fail('expiresInDays 须为 1 到 365 的整数')
    const expiresAt=new Date(Date.now()+days*86400000).toISOString()
    db.prepare('INSERT INTO grants(tokenHash,id,projectId,expiresAt) VALUES(?,?,?,?)').run(hash(token),key,projectId,expiresAt)
    return {id:key,projectId,token,expiresAt}
  }
  if(area==='grants' && method==='DELETE' && key){
    db.prepare('DELETE FROM grants WHERE id=?').run(key)
    return {id:key,revoked:true}
  }
  if(path==='/instances/api'&&method==='POST'){
    if(!localRequest)fail('注册 API 工作 Bot 限本机所有者',403)
    return registerApiBot(db,dataDir,b)
  }
  if(area==='instances'&&key&&sub==='settings'&&['GET','POST'].includes(method)){
    if(!localRequest||key==='main')fail('工作 Bot 设置限本机所有者操作',403)
    if(isSubbotId(db,key))fail('小毛球请通过 /subbots 接口管理',409)
    if(method==='GET')return botSettings(db,key)
    const settings=saveBotSettings(db,key,b)
    changed(db,'instance',{instanceId:key})
    return settings
  }
  if(path==='/instances'&&method==='GET')return [{id:'main',name:'毛球',botCategory:'main',online:true,availableActions:['message','delegate']},
    ...listBots(db,dataDir,plugins).map(bot=>({...bot,...bot.settings}))]
  if(path==='/threads/main'&&method==='GET')return mainThread(db)
  if(path==='/threads'&&method==='GET'){
    if(query.get('state')==='purged'&&(!principal.owner||!localRequest))fail('已清理原生绑定目录限本机所有者',403)
    return listThreads(db,query)
  }
  if(path==='/threads'&&method==='POST'){
    const instanceId=b.instanceId??'main'
    const thread=createThread(db,dataDir,{instanceId,projectId:b.projectId,title:b.title,modelId:b.modelId,
      providerId:b.providerId,reasoningEffort:b.reasoningEffort,selectionScope:b.selectionScope})
    if(b.firstMessage===undefined)return thread
    if(!b.firstMessage||typeof b.firstMessage!=='object'||Array.isArray(b.firstMessage))fail('首条消息格式无效')
    executionAccess(instanceId)
    const receipt=sendInput(db,dataDir,thread,b.firstMessage)
    return {thread:getThread(db,thread.id),receipt}
  }
  if(area==='threads' && key){
    const thread=getThread(db,key)
    if(sub==='impact'&&method==='GET'){
      if(thread.state==='purged'&&!localRequest)fail('已清理原生绑定限本机所有者核对',403)
      return threadImpact(db,key)
    }
    if(sub==='budget'&&['GET','POST'].includes(method)){
      if(!localRequest||!isInternalBotInstance(db,String(thread.instanceId)))fail('工具预算设置限本机毛球或小毛球会话',403)
      if(method==='GET')return {toolBudget:thread.toolBudget?JSON.parse(thread.toolBudget):null}
      if(!Object.hasOwn(b,'toolBudget'))fail('请提供工具预算或 null')
      const toolBudget=budgetOverride(dataDir,b.toolBudget)
      db.prepare('UPDATE threads SET toolBudget=? WHERE id=?').run(toolBudget?JSON.stringify(toolBudget):null,key)
      return {toolBudget}
    }
    if(sub==='lifecycle'&&method==='POST'){
      if(b.action==='releaseNative'&&(!principal.owner||!localRequest))fail('原生会话解绑限本机所有者确认',403)
      if(!isInternalBotInstance(db,String(thread.instanceId))&&thread.sessionId&&['archive','restore','fork','deleteNative','releaseNative'].includes(b.action))executionAccess(thread.instanceId)
      return threadLifecycle(db,key,b,dataDir)
    }
    if(['deleted','purged'].includes(thread.state))fail('会话已移出工作台；可在最近删除查看可恢复的会话',410)
    if(sub==='share'&&method==='POST')return shareThread(db,dataDir,key,b,localRequest)
    if(sub==='handoff'&&method==='POST')return createExplicitHandoff(db,dataDir,key,b,localRequest)
    if(sub==='export'&&method==='GET')return exportThread(db,key)
    if(sub==='context'&&method==='GET'){
      if(!localRequest)fail('上下文状态限本机所有者读取',403)
      return contextStatus(db,dataDir,key,plugins)
    }
    if(!sub && method==='GET'){
      const taskData=thread.taskId?taskView(db,thread.taskId):{run:latestRun(db,key),commands:db.prepare('SELECT * FROM commands WHERE threadId=? ORDER BY rowid').all(key).map(c=>unpack(c,['payload']))}
      const page=query.has('messageLimit')?messagePage(db,key,null,query.get('messageLimit')):{messages:messages(db,key)}
      const submittedArtifacts=!!taskData.run&&hasRunArtifacts(db,key,taskData.run.id)
      const isSub=isSubbotId(db,String(thread.instanceId))
      let mainChat:any=undefined
      if(thread.instanceId==='main'){
        const settings=modelSettings(dataDir,plugins?.providers())
        mainChat={
          pending:pendingChat(db,thread.id),
          model:settings.models.find(m=>m.id===settings.activeId)?.name
        }
      }else if(isSub){
        const subbot=getSubbot(db,dataDir,String(thread.instanceId),plugins)
        mainChat={
          pending:pendingChat(db,thread.id),
          model:subbot.resolvedModel?.modelName,
          modelMode:subbot.modelMode,
          modelAvailable:subbot.resolvedModel?.available??false,
          modelReason:subbot.resolvedModel?.reason,
          subbot:{
            id:subbot.id,
            displayName:subbot.displayName,
            lifecycleState:subbot.lifecycleState,
            rolePrompt:subbot.rolePrompt,
            revision:subbot.revision
          }
        }
      }
      return {thread,...page,...taskData,submittedArtifacts,mainChat,model:modelView(db,thread),cursor:one(db,'SELECT COALESCE(MAX(cursor),0) c FROM events').c}
    }
    if(sub==='messages'&&method==='GET')return messagePage(db,key,query.get('before'),query.get('limit'))
    if(sub==='messages'&&method==='POST'){executionAccess(thread.instanceId);return sendInput(db,dataDir,thread,b)}
    if(sub==='model'&&method==='POST'){
      executionAccess(thread.instanceId)
      return b.prepare===true
        ? prepareModels(db,thread)
        : selectModel(db,thread,Object.hasOwn(b,'modelId')?b.modelId:undefined,{
            reasoningEffort:Object.hasOwn(b,'reasoningEffort')?b.reasoningEffort:undefined,
            providerId:Object.hasOwn(b,'providerId')?b.providerId:undefined,
            scope:b.scope==='thread'?'thread':b.scope==='run'?'run':undefined,
            allowManual:Boolean(b.allowManual)
          })
    }
  }
  if(path==='/tasks/draft'&&method==='POST'){executionAccess(required(b.instanceId,'instanceId'));return draftDelegate(db,dataDir,b)}
  if(path==='/tasks'&&method==='POST'){executionAccess(required(b.instanceId,'instanceId'));return delegate(db,dataDir,b)}
  if(area==='tasks'&&key&&sub==='review'&&method==='POST')return reviewDelivery(db,key,b)
  if(area==='tasks'&&key&&sub==='communication'&&method==='GET')return taskCommunications(db,key)
  if(area==='tasks'&&key&&sub==='dependencies'){
    if(!localRequest)fail('任务依赖管理限本机所有者',403)
    if(method==='GET')return getTaskDependencies(db,key)
    if(method==='POST'){
      if(!Array.isArray(b.dependsOnTaskIds))fail('dependsOnTaskIds 须为任务 ID 数组')
      return setTaskDependencies(db,key,b.dependsOnTaskIds)
    }
  }
  if(area==='tasks'&&key&&sub==='coordination'&&method==='POST'){
    if(!localRequest)fail('协调授权限本机所有者',403)
    return manageCoordination(db,key,b)
  }
  if(area==='tasks'&&key&&method==='GET')return taskView(db,key)
  if(area==='runs'&&key&&sub==='recovery'&&method==='POST')return reconcileRun(db,key,b)
  if(area==='runs'&&key&&sub==='commands'&&method==='POST'){
    executionAccess(must(db,'SELECT instanceId FROM runs WHERE id=?',key).instanceId)
    return control(db,dataDir,key,b)
  }
  fail('接口不存在',404)
}
