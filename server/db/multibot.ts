import type { DatabaseSync } from 'node:sqlite'

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c: any) => String(c.name) === column)
}

export function initMultiBotSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subbots(
      id TEXT PRIMARY KEY REFERENCES instances(id),
      displayName TEXT NOT NULL,
      rolePrompt TEXT NOT NULL DEFAULT '',
      lifecycleState TEXT NOT NULL DEFAULT 'active' CHECK(lifecycleState IN ('active','paused','archived','deleted')),
      lifecyclePolicy TEXT NOT NULL DEFAULT 'persistent' CHECK(lifecyclePolicy IN ('persistent','ephemeral')),
      modelMode TEXT NOT NULL DEFAULT 'inherit' CHECK(modelMode IN ('inherit','explicit')),
      modelId TEXT,
      permissionsJson TEXT NOT NULL DEFAULT '{}',
      projectIdsJson TEXT NOT NULL DEFAULT '[]',
      personalScope INTEGER NOT NULL DEFAULT 1 CHECK(personalScope IN (0,1)),
      createdBy TEXT NOT NULL DEFAULT 'owner' CHECK(createdBy IN ('owner','main_bot')),
      createdByMessageId TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      archivedAt TEXT,
      deletedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS subbots_lifecycle ON subbots(lifecycleState, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS bot_teams(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      projectId TEXT NOT NULL REFERENCES projects(id),
      description TEXT NOT NULL DEFAULT '',
      leadBotId TEXT NOT NULL DEFAULT 'main',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','archived')),
      revision INTEGER NOT NULL DEFAULT 1,
      createdBy TEXT NOT NULL DEFAULT 'owner' CHECK(createdBy IN ('owner','main_bot')),
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_teams_project ON bot_teams(projectId, status, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS bot_team_members(
      teamId TEXT NOT NULL REFERENCES bot_teams(id) ON DELETE CASCADE,
      botId TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      responsibilities TEXT NOT NULL DEFAULT '',
      canDirectCommunicate INTEGER NOT NULL DEFAULT 1 CHECK(canDirectCommunicate IN (0,1)),
      addedAt TEXT NOT NULL,
      PRIMARY KEY(teamId, botId)
    );
    CREATE INDEX IF NOT EXISTS bot_team_members_bot ON bot_team_members(botId);

    CREATE TABLE IF NOT EXISTS project_specs(
      id TEXT PRIMARY KEY,
      projectId TEXT NOT NULL REFERENCES projects(id),
      category TEXT NOT NULL CHECK(category IN ('requirement','constraint','decision','acceptance')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','archived')),
      version INTEGER NOT NULL DEFAULT 1,
      author TEXT NOT NULL,
      sourceKind TEXT NOT NULL DEFAULT 'owner' CHECK(sourceKind IN ('owner','main_bot','home_record','chat_message')),
      sourceRef TEXT,
      homeRecordId TEXT REFERENCES records(id),
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_specs_project ON project_specs(projectId, status, category, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS project_spec_revisions(
      specId TEXT NOT NULL REFERENCES project_specs(id),
      version INTEGER NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      author TEXT NOT NULL,
      sourceKind TEXT NOT NULL,
      sourceRef TEXT,
      createdAt TEXT NOT NULL,
      PRIMARY KEY(specId, version)
    );

    CREATE TABLE IF NOT EXISTS bot_memories(
      id TEXT PRIMARY KEY,
      botId TEXT NOT NULL REFERENCES subbots(id),
      scopeType TEXT NOT NULL CHECK(scopeType IN ('personal','project')),
      projectId TEXT REFERENCES projects(id),
      kind TEXT NOT NULL CHECK(kind IN ('fact','experience','preference','todo','handoff')),
      factKey TEXT,
      body TEXT NOT NULL,
      sourceRef TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      forgotten INTEGER NOT NULL DEFAULT 0 CHECK(forgotten IN (0,1)),
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      CHECK((scopeType='personal' AND projectId IS NULL) OR (scopeType='project' AND projectId IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS bot_memories_scope ON bot_memories(botId, scopeType, projectId, forgotten, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS bot_memory_revisions(
      memoryId TEXT NOT NULL REFERENCES bot_memories(id) ON DELETE CASCADE,
      rev INTEGER NOT NULL,
      kind TEXT NOT NULL,
      factKey TEXT,
      body TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      PRIMARY KEY(memoryId, rev)
    );

    CREATE TABLE IF NOT EXISTS task_dependencies(
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      dependsOnTaskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,
      PRIMARY KEY(taskId, dependsOnTaskId),
      CHECK(taskId <> dependsOnTaskId)
    );
    CREATE INDEX IF NOT EXISTS task_dependencies_dep ON task_dependencies(dependsOnTaskId);

    CREATE TABLE IF NOT EXISTS bot_messages(
      id TEXT PRIMARY KEY,
      projectId TEXT REFERENCES projects(id),
      teamId TEXT REFERENCES bot_teams(id),
      taskId TEXT REFERENCES tasks(id),
      runId TEXT REFERENCES runs(id),
      senderBotId TEXT NOT NULL,
      senderKind TEXT NOT NULL CHECK(senderKind IN ('owner','main_bot','subbot','work_bot','system')),
      recipientBotId TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('assign','progress','question','reply','handoff','blocked','delivery','review','completed','user_override','supervision')),
      body TEXT NOT NULL,
      refsJson TEXT NOT NULL DEFAULT '[]',
      replyTo TEXT,
      dedupKey TEXT UNIQUE,
      depth INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'delivered' CHECK(status IN ('delivered','acknowledged','acted','rejected')),
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_messages_project ON bot_messages(projectId, createdAt DESC);
    CREATE INDEX IF NOT EXISTS bot_messages_task ON bot_messages(taskId, createdAt DESC);
    CREATE INDEX IF NOT EXISTS bot_messages_team ON bot_messages(teamId, createdAt DESC);
    CREATE INDEX IF NOT EXISTS bot_messages_recipient ON bot_messages(recipientBotId, status, createdAt DESC);

    CREATE TABLE IF NOT EXISTS deliverables(
      id TEXT PRIMARY KEY,
      projectId TEXT REFERENCES projects(id),
      taskId TEXT REFERENCES tasks(id),
      runId TEXT REFERENCES runs(id),
      botId TEXT NOT NULL,
      format TEXT NOT NULL CHECK(format IN ('md','docx','pdf','xlsx')),
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      attachmentId TEXT REFERENCES attachments(id),
      localPath TEXT,
      sourceRefsJson TEXT NOT NULL DEFAULT '[]',
      verificationJson TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'verified' CHECK(status IN ('draft','verified','failed','superseded')),
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS deliverables_project ON deliverables(projectId, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS deliverables_task ON deliverables(taskId, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS deliverables_bot ON deliverables(botId, updatedAt DESC);
  `)

  if (!hasColumn(db, 'tasks', 'teamId')) {
    db.exec('ALTER TABLE tasks ADD COLUMN teamId TEXT REFERENCES bot_teams(id)')
  }
  if (!hasColumn(db, 'tasks', 'specSnapshot')) {
    db.exec('ALTER TABLE tasks ADD COLUMN specSnapshot TEXT')
  }
  if (!hasColumn(db, 'tasks', 'priority')) {
    db.exec('ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'tasks', 'supervisionState')) {
    db.exec('ALTER TABLE tasks ADD COLUMN supervisionState TEXT')
  }
  if (!hasColumn(db, 'automation_schedules', 'executorBotId')) {
    db.exec("ALTER TABLE automation_schedules ADD COLUMN executorBotId TEXT NOT NULL DEFAULT 'main'")
  }
  if (!hasColumn(db, 'goals', 'executorBotId')) {
    db.exec("ALTER TABLE goals ADD COLUMN executorBotId TEXT NOT NULL DEFAULT 'main'")
  }
  if (!hasColumn(db, 'goals', 'teamId')) {
    db.exec('ALTER TABLE goals ADD COLUMN teamId TEXT REFERENCES bot_teams(id)')
  }
}
