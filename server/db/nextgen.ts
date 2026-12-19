import type { DatabaseSync } from 'node:sqlite'

export function hasHistoryFts(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='history_fts'").get())
}

export function initGoalAcceptanceSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE goals ADD COLUMN acceptanceChecks TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE goals ADD COLUMN acceptanceResults TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE goal_handoffs ADD COLUMN acceptanceResults TEXT NOT NULL DEFAULT '[]';
  `)
}

export function initSelfImproveSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS optimization_proposals(
      id TEXT PRIMARY KEY,
      fingerprint TEXT,
      source TEXT NOT NULL CHECK(source IN ('diagnostic','main_bot','agent','user')),
      category TEXT NOT NULL CHECK(category IN ('context','model','policy','bot','persona','automation','maintenance')),
      title TEXT NOT NULL,
      rationale TEXT NOT NULL,
      impact TEXT NOT NULL DEFAULT 'low' CHECK(impact IN ('low','medium','high')),
      actionKind TEXT NOT NULL CHECK(actionKind IN ('context_settings','chat_policy','model_params','bot_settings','persona_append','persona_replace','compact_thread','dream_run','advisory')),
      payload TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','dismissed','reverted')),
      rollbackSnapshot TEXT,
      appliedAt TEXT,
      revertedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS optimization_proposals_status ON optimization_proposals(status, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS optimization_proposals_fp ON optimization_proposals(fingerprint, status);

    CREATE TABLE IF NOT EXISTS self_diagnostics_log(
      id TEXT PRIMARY KEY,
      health TEXT NOT NULL CHECK(health IN ('healthy','attention','needs_action')),
      score INTEGER NOT NULL,
      summary TEXT NOT NULL,
      findingsJson TEXT NOT NULL DEFAULT '[]',
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS self_diagnostics_created ON self_diagnostics_log(createdAt DESC);
  `)
}

export function initNextGenSchema(db: DatabaseSync) {
  const jobCols = new Set(db.prepare('PRAGMA table_info(chat_jobs)').all().map((c: any) => String(c.name)))
  if (!jobCols.has('payload')) db.exec('ALTER TABLE chat_jobs ADD COLUMN payload TEXT')

  db.exec(`
    CREATE TABLE IF NOT EXISTS context_segments(
      segmentId TEXT PRIMARY KEY,
      threadId TEXT NOT NULL REFERENCES threads(id),
      projectId TEXT REFERENCES projects(id),
      fromMessageId TEXT NOT NULL REFERENCES messages(id),
      throughMessageId TEXT NOT NULL REFERENCES messages(id),
      fromRowid INTEGER NOT NULL,
      throughRowid INTEGER NOT NULL,
      contextRevision INTEGER NOT NULL,
      resetVersion INTEGER NOT NULL,
      schemaVersion INTEGER NOT NULL DEFAULT 1,
      modelId TEXT,
      shareScope TEXT NOT NULL DEFAULT 'full',
      topic TEXT NOT NULL,
      brief TEXT NOT NULL,
      payload TEXT NOT NULL,
      tokenEstimate INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','invalidated')),
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS context_segments_thread ON context_segments(threadId, status, throughRowid DESC);
    CREATE INDEX IF NOT EXISTS context_segments_project ON context_segments(projectId, status, createdAt DESC);

    CREATE TABLE IF NOT EXISTS context_compaction_jobs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      threadId TEXT NOT NULL REFERENCES threads(id),
      status TEXT NOT NULL CHECK(status IN ('queued','working','done','failed','stale','cancelled')),
      trigger TEXT NOT NULL CHECK(trigger IN ('soft_threshold','hard_threshold','manual','overflow_retry')),
      fromMessageId TEXT,
      throughMessageId TEXT,
      expectedContextRevision INTEGER NOT NULL DEFAULT 0,
      expectedResetVersion INTEGER NOT NULL DEFAULT 0,
      segmentId TEXT,
      error TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS context_compaction_dispatch ON context_compaction_jobs(status, id);
    CREATE INDEX IF NOT EXISTS context_compaction_thread ON context_compaction_jobs(threadId, id DESC);

    CREATE TABLE IF NOT EXISTS context_runs(
      threadId TEXT PRIMARY KEY REFERENCES threads(id),
      modelId TEXT,
      budgetJson TEXT NOT NULL,
      layersJson TEXT NOT NULL,
      lastCompactionStatus TEXT,
      lastCompactionAt TEXT,
      lastCompactionError TEXT,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS history_index_entries(
      key INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK(kind IN ('message','segment')),
      objectId TEXT NOT NULL,
      threadId TEXT NOT NULL REFERENCES threads(id),
      projectId TEXT,
      role TEXT,
      createdAt TEXT NOT NULL,
      sourceRowid INTEGER NOT NULL DEFAULT 0,
      contextRevision INTEGER NOT NULL DEFAULT 0,
      resetVersion INTEGER NOT NULL DEFAULT 0,
      hasAttachments INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'user_visible',
      body TEXT NOT NULL,
      UNIQUE(kind, objectId)
    );
    CREATE INDEX IF NOT EXISTS history_index_thread ON history_index_entries(threadId, kind, sourceRowid);
    CREATE INDEX IF NOT EXISTS history_index_project ON history_index_entries(projectId, kind, createdAt DESC);

    CREATE TABLE IF NOT EXISTS history_embeddings(
      entryKey INTEGER NOT NULL REFERENCES history_index_entries(key) ON DELETE CASCADE,
      providerId TEXT NOT NULL,
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      version TEXT NOT NULL,
      vector TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY(entryKey, providerId, model, dimensions, version)
    );
    CREATE INDEX IF NOT EXISTS history_embeddings_model ON history_embeddings(providerId, model, dimensions, version);

    CREATE TABLE IF NOT EXISTS dreaming_state(
      scopeKey TEXT PRIMARY KEY,
      lastMessageRowid INTEGER NOT NULL DEFAULT 0,
      lastRecordUpdatedAt TEXT,
      lastRunAt TEXT,
      lastStatus TEXT,
      lastError TEXT,
      extractedCount INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS memory_candidate_meta(
      candidateId TEXT PRIMARY KEY REFERENCES memory_candidates(id) ON DELETE CASCADE,
      sourceKind TEXT NOT NULL DEFAULT 'chat_turn',
      evidenceQuote TEXT,
      sourceMessageIds TEXT NOT NULL DEFAULT '[]',
      candidateKind TEXT NOT NULL DEFAULT 'fact',
      conflictRecordId TEXT,
      proposedRevision TEXT
    );

    CREATE TABLE IF NOT EXISTS automation_schedules(
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL,
      projectId TEXT REFERENCES projects(id),
      originThreadId TEXT NOT NULL REFERENCES threads(id),
      workThreadId TEXT REFERENCES threads(id),
      sourceMessageId TEXT,
      actionKind TEXT NOT NULL CHECK(actionKind IN ('reminder','deterministic','agent_turn','goal_wake','dreaming')),
      instruction TEXT NOT NULL,
      actionConfig TEXT NOT NULL DEFAULT '{}',
      triggerKind TEXT NOT NULL CHECK(triggerKind IN ('once','cron','interval','condition','event')),
      triggerConfig TEXT NOT NULL DEFAULT '{}',
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      nextRunAt TEXT,
      lastRunAt TEXT,
      lastOutcome TEXT,
      lastError TEXT,
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','completed','cancelled','budget_paused','failed')),
      misfirePolicy TEXT NOT NULL DEFAULT 'coalesce' CHECK(misfirePolicy IN ('skip','coalesce','catch_up')),
      maxCatchUp INTEGER NOT NULL DEFAULT 1,
      overlapPolicy TEXT NOT NULL DEFAULT 'skip' CHECK(overlapPolicy IN ('skip','coalesce','queue')),
      maxQueued INTEGER NOT NULL DEFAULT 1,
      notifyPolicy TEXT NOT NULL DEFAULT 'on_change' CHECK(notifyPolicy IN ('always','on_complete','on_change','on_error','silent')),
      budgetConfig TEXT NOT NULL DEFAULT '{}',
      budgetUsed TEXT NOT NULL DEFAULT '{}',
      conditionState TEXT NOT NULL DEFAULT '{}',
      authScope TEXT NOT NULL DEFAULT '{}',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS automation_due ON automation_schedules(state, nextRunAt) WHERE state='active' AND nextRunAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS automation_project ON automation_schedules(projectId, state, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS automation_occurrences(
      id TEXT PRIMARY KEY,
      scheduleId TEXT NOT NULL REFERENCES automation_schedules(id) ON DELETE CASCADE,
      triggerKey TEXT NOT NULL,
      plannedAt TEXT NOT NULL,
      startedAt TEXT,
      finishedAt TEXT,
      status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','skipped','cancelled','uncertain','budget_paused','awaiting_approval')),
      chatJobId INTEGER,
      taskId TEXT,
      runId TEXT,
      eventPayload TEXT,
      resultSummary TEXT,
      resultDigest TEXT,
      usageJson TEXT,
      error TEXT,
      notified INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      UNIQUE(scheduleId, triggerKey)
    );
    CREATE INDEX IF NOT EXISTS automation_occ_schedule ON automation_occurrences(scheduleId, createdAt DESC);
    CREATE INDEX IF NOT EXISTS automation_occ_status ON automation_occurrences(status, plannedAt);

    CREATE TABLE IF NOT EXISTS goals(
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      goalText TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('goal','iteration','watch')),
      status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('draft','ready','running','waiting_dependency','waiting_schedule','waiting_approval','paused','budget_paused','blocked','completed','failed','cancelled')),
      projectId TEXT REFERENCES projects(id),
      originThreadId TEXT NOT NULL REFERENCES threads(id),
      workThreadId TEXT NOT NULL REFERENCES threads(id),
      sourceMessageId TEXT,
      scheduleId TEXT REFERENCES automation_schedules(id),
      acceptanceCriteria TEXT NOT NULL DEFAULT '[]',
      constraints TEXT NOT NULL DEFAULT '[]',
      allowedInstances TEXT NOT NULL DEFAULT '[]',
      allowedTools TEXT,
      modelId TEXT,
      currentPhase TEXT NOT NULL DEFAULT 'init',
      iterationCount INTEGER NOT NULL DEFAULT 0,
      noProgressStreak INTEGER NOT NULL DEFAULT 0,
      maxNoProgress INTEGER NOT NULL DEFAULT 3,
      waitingDependency TEXT,
      evidenceRefs TEXT NOT NULL DEFAULT '[]',
      artifactRefs TEXT NOT NULL DEFAULT '[]',
      budgetConfig TEXT NOT NULL DEFAULT '{}',
      budgetUsed TEXT NOT NULL DEFAULT '{}',
      nextWakeAt TEXT,
      notifyPolicy TEXT NOT NULL DEFAULT 'on_change',
      lastProgress TEXT,
      pauseReason TEXT,
      lastError TEXT,
      userNotes TEXT NOT NULL DEFAULT '[]',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS goals_status_wake ON goals(status, nextWakeAt);
    CREATE INDEX IF NOT EXISTS goals_project ON goals(projectId, status, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS goal_iterations(
      id TEXT PRIMARY KEY,
      goalId TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      goalRevision INTEGER NOT NULL,
      iterationNumber INTEGER NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      triggerKind TEXT NOT NULL,
      triggerKey TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','completed','waiting_dependency','waiting_approval','budget_paused','blocked','failed','cancelled','no_progress')),
      chatJobId INTEGER,
      contextEpoch INTEGER NOT NULL DEFAULT 1,
      hypothesis TEXT,
      actionTaken TEXT,
      taskId TEXT,
      runId TEXT,
      metricsBefore TEXT,
      metricsAfter TEXT,
      progressed INTEGER NOT NULL DEFAULT 0,
      evidenceJson TEXT NOT NULL DEFAULT '[]',
      summary TEXT,
      nextRecommendation TEXT,
      usageJson TEXT,
      error TEXT,
      startedAt TEXT,
      finishedAt TEXT,
      createdAt TEXT NOT NULL,
      UNIQUE(goalId, triggerKey)
    );
    CREATE INDEX IF NOT EXISTS goal_iterations_goal ON goal_iterations(goalId, iterationNumber DESC, attempt DESC);

    CREATE TABLE IF NOT EXISTS goal_handoffs(
      id TEXT PRIMARY KEY,
      goalId TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      goalRevision INTEGER NOT NULL,
      iterationNumber INTEGER NOT NULL,
      contextEpoch INTEGER NOT NULL,
      reason TEXT NOT NULL,
      phase TEXT NOT NULL,
      verifiedAchievements TEXT NOT NULL DEFAULT '[]',
      unverifiedClaims TEXT NOT NULL DEFAULT '[]',
      refsJson TEXT NOT NULL DEFAULT '{}',
      constraintsJson TEXT NOT NULL DEFAULT '[]',
      budgetSnapshot TEXT NOT NULL DEFAULT '{}',
      blockersJson TEXT NOT NULL DEFAULT '[]',
      nextStep TEXT,
      invalidated INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS goal_handoffs_goal ON goal_handoffs(goalId, invalidated, contextEpoch DESC, createdAt DESC);
  `)

  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(body, tokenize='trigram')")
  } catch (e) {
    if (!/no such module: fts5|no such tokenizer: trigram/i.test((e as Error).message)) throw e
  }
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string) {
  const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c: any) => String(c.name)))
  if (!cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function initV18AutonomousSchema(db: DatabaseSync) {
  // Stage 01: Collection stable key upsert & user-edited field ownership
  addColumnIfMissing(db, 'collection_entries', 'source_key', 'TEXT')
  addColumnIfMissing(db, 'collection_entries', 'user_edited_fields', "TEXT NOT NULL DEFAULT '[]'")
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS entries_collection_source_key
    ON collection_entries(collection_id, source_key) WHERE source_key IS NOT NULL;
  `)

  // Stage 01 & 02: Occurrence delivery verification receipt & rolling call count
  addColumnIfMissing(db, 'automation_occurrences', 'deliveryJson', 'TEXT')
  addColumnIfMissing(db, 'automation_occurrences', 'modelCallsUsed', 'INTEGER NOT NULL DEFAULT 0')

  // Stage 02: Long-term maintenance policy, subgoal parent delegation, and transactional event inbox
  addColumnIfMissing(db, 'goals', 'maintenancePolicy', 'TEXT')
  addColumnIfMissing(db, 'goals', 'parentGoalId', 'TEXT')
  addColumnIfMissing(db, 'goals', 'rollingUsageJson', "TEXT NOT NULL DEFAULT '[]'")
  addColumnIfMissing(db, 'goal_iterations', 'experimentJson', 'TEXT')
  addColumnIfMissing(db, 'goal_iterations', 'modelCallsUsed', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'optimization_proposals', 'trialState', 'TEXT')

  db.exec(`
    CREATE TABLE IF NOT EXISTS automation_event_inbox(
      id TEXT PRIMARY KEY,
      scopeKind TEXT NOT NULL CHECK(scopeKind IN ('schedule','goal')),
      scopeId TEXT NOT NULL,
      source TEXT NOT NULL,
      eventType TEXT NOT NULL,
      eventId TEXT NOT NULL,
      eventKey TEXT NOT NULL,
      projectId TEXT REFERENCES projects(id),
      payload TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','claimed','acked','discarded')),
      claimedBy TEXT,
      claimedAt TEXT,
      settledAt TEXT,
      settleReason TEXT,
      createdAt TEXT NOT NULL,
      UNIQUE(scopeKind, scopeId, source, eventKey)
    );
    CREATE INDEX IF NOT EXISTS automation_event_inbox_scope ON automation_event_inbox(scopeKind, scopeId, status, createdAt);

    CREATE TABLE IF NOT EXISTS experience_records(
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      projectId TEXT REFERENCES projects(id),
      fingerprint TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      condition TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL DEFAULT 'success' CHECK(outcome IN ('success','failure','mixed')),
      stage TEXT NOT NULL DEFAULT 'clue' CHECK(stage IN ('clue','candidate','trial','adopted','reverted','archived')),
      sourceRef TEXT,
      skillId TEXT,
      trialMetricsJson TEXT NOT NULL DEFAULT '{}',
      usageCount INTEGER NOT NULL DEFAULT 0,
      verifiedCount INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS experience_records_scope ON experience_records(scope, stage, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS experience_records_fp ON experience_records(scope, fingerprint);
  `)
  addColumnIfMissing(db, 'automation_event_inbox', 'handoffRef', 'TEXT')
}

export function initAgentModelsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_providers(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      adapterKey TEXT NOT NULL CHECK(adapterKey IN ('codex','dsh','hermes','antigravity')),
      protocol TEXT NOT NULL DEFAULT 'native',
      authMode TEXT NOT NULL DEFAULT 'native' CHECK(authMode IN ('official','api_key','env_key','native')),
      baseUrl TEXT,
      wireApi TEXT,
      envKeyName TEXT,
      credentialRef TEXT,
      credentialOrigin TEXT,
      modelsJson TEXT NOT NULL DEFAULT '[]',
      cachedModelsJson TEXT NOT NULL DEFAULT '[]',
      cachedAt TEXT,
      lastDiscoveryError TEXT,
      defaultModel TEXT,
      defaultEffort TEXT,
      supportedEffortsJson TEXT NOT NULL DEFAULT '[]',
      headersJson TEXT NOT NULL DEFAULT '{}',
      extraConfigJson TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'user',
      sourceFingerprint TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_providers_adapter ON agent_providers(adapterKey, enabled, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS agent_providers_fp ON agent_providers(adapterKey, sourceFingerprint);

    CREATE TABLE IF NOT EXISTS agent_instance_bindings(
      instanceId TEXT PRIMARY KEY,
      adapterKey TEXT NOT NULL CHECK(adapterKey IN ('codex','dsh','hermes','antigravity')),
      providerId TEXT REFERENCES agent_providers(id) ON DELETE SET NULL,
      defaultModel TEXT,
      defaultEffort TEXT,
      configVersion INTEGER NOT NULL DEFAULT 1,
      appliedVersion INTEGER NOT NULL DEFAULT 0,
      applyState TEXT NOT NULL DEFAULT 'saved' CHECK(applyState IN ('unconfigured','saved','pending_apply','applied','verified','failed')),
      effectiveJson TEXT NOT NULL DEFAULT '{}',
      lastTestJson TEXT,
      previousBindingJson TEXT,
      updatedAt TEXT NOT NULL
    );
  `)
  addColumnIfMissing(db, 'automation_event_inbox', 'handoffRef', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'selectedProviderId', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'selectedEffort', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'currentEffort', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'selectionScope', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'effectiveSource', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'updatedAt', 'TEXT')
}

export function initAgentModelsCloseoutSchema(db: DatabaseSync) {
  addColumnIfMissing(db, 'agent_instance_bindings', 'appliedBindingJson', 'TEXT')
  addColumnIfMissing(db, 'agent_instance_bindings', 'pendingIntentJson', 'TEXT')
  addColumnIfMissing(db, 'agent_instance_bindings', 'isolatedReason', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'baselineModel', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'baselineEffort', 'TEXT')
  addColumnIfMissing(db, 'thread_models', 'restoreBaselineNext', 'INTEGER NOT NULL DEFAULT 0')

  // Backfill appliedBindingJson for already-applied v18 bindings so upgrades preserve applied defaults.
  db.exec(`
    UPDATE agent_instance_bindings
    SET appliedBindingJson = json_object(
      'providerId', providerId,
      'defaultModel', defaultModel,
      'defaultEffort', defaultEffort,
      'version', appliedVersion,
      'appliedAt', updatedAt
    )
    WHERE appliedBindingJson IS NULL
      AND appliedVersion > 0
      AND applyState IN ('applied', 'verified');

    CREATE TABLE IF NOT EXISTS agent_legacy_imports(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('mcp','skill','prompt')),
      name TEXT NOT NULL,
      sourceDb TEXT NOT NULL,
      sourceId TEXT NOT NULL,
      fingerprint TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 0,
      payloadJson TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'imported' CHECK(status IN ('imported','preserved_native','disabled')),
      note TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_legacy_imports_kind ON agent_legacy_imports(kind, status, updatedAt DESC);
  `)
}

export function initAgentModelsAntigravitySchema(db: DatabaseSync) {
  const provSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_providers'").get()?.sql ?? '')
  const bindSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_instance_bindings'").get()?.sql ?? '')
  if (provSql.includes("'antigravity'") && bindSql.includes("'antigravity'")) return
  const provCols = 'id,name,adapterKey,protocol,authMode,baseUrl,wireApi,envKeyName,credentialRef,credentialOrigin,modelsJson,cachedModelsJson,cachedAt,lastDiscoveryError,defaultModel,defaultEffort,supportedEffortsJson,headersJson,extraConfigJson,enabled,source,sourceFingerprint,createdAt,updatedAt'
  const bindCols = 'instanceId,adapterKey,providerId,defaultModel,defaultEffort,configVersion,appliedVersion,applyState,effectiveJson,lastTestJson,previousBindingJson,updatedAt,appliedBindingJson,pendingIntentJson,isolatedReason'
  db.exec(`
    ALTER TABLE agent_instance_bindings RENAME TO agent_instance_bindings_v24;
    ALTER TABLE agent_providers RENAME TO agent_providers_v24;
    CREATE TABLE agent_providers(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      adapterKey TEXT NOT NULL CHECK(adapterKey IN ('codex','dsh','hermes','antigravity')),
      protocol TEXT NOT NULL DEFAULT 'native',
      authMode TEXT NOT NULL DEFAULT 'native' CHECK(authMode IN ('official','api_key','env_key','native')),
      baseUrl TEXT,
      wireApi TEXT,
      envKeyName TEXT,
      credentialRef TEXT,
      credentialOrigin TEXT,
      modelsJson TEXT NOT NULL DEFAULT '[]',
      cachedModelsJson TEXT NOT NULL DEFAULT '[]',
      cachedAt TEXT,
      lastDiscoveryError TEXT,
      defaultModel TEXT,
      defaultEffort TEXT,
      supportedEffortsJson TEXT NOT NULL DEFAULT '[]',
      headersJson TEXT NOT NULL DEFAULT '{}',
      extraConfigJson TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'user',
      sourceFingerprint TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    INSERT INTO agent_providers(${provCols}) SELECT ${provCols} FROM agent_providers_v24;
    CREATE TABLE agent_instance_bindings(
      instanceId TEXT PRIMARY KEY,
      adapterKey TEXT NOT NULL CHECK(adapterKey IN ('codex','dsh','hermes','antigravity')),
      providerId TEXT REFERENCES agent_providers(id) ON DELETE SET NULL,
      defaultModel TEXT,
      defaultEffort TEXT,
      configVersion INTEGER NOT NULL DEFAULT 1,
      appliedVersion INTEGER NOT NULL DEFAULT 0,
      applyState TEXT NOT NULL DEFAULT 'saved' CHECK(applyState IN ('unconfigured','saved','pending_apply','applied','verified','failed')),
      effectiveJson TEXT NOT NULL DEFAULT '{}',
      lastTestJson TEXT,
      previousBindingJson TEXT,
      updatedAt TEXT NOT NULL,
      appliedBindingJson TEXT,
      pendingIntentJson TEXT,
      isolatedReason TEXT
    );
    INSERT INTO agent_instance_bindings(${bindCols}) SELECT ${bindCols} FROM agent_instance_bindings_v24;
    DROP TABLE agent_instance_bindings_v24;
    DROP TABLE agent_providers_v24;
    CREATE INDEX IF NOT EXISTS agent_providers_adapter ON agent_providers(adapterKey, enabled, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS agent_providers_fp ON agent_providers(adapterKey, sourceFingerprint);
  `)
}
