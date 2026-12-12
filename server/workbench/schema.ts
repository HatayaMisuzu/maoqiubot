import type { DatabaseSync } from 'node:sqlite'

export function initWorkboardScans(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workboard_scans (
      queue TEXT PRIMARY KEY, throughRow INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 0, lastEventCursor INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS runs_task ON runs(taskId);
    CREATE INDEX IF NOT EXISTS workboard_scope_order ON workboard_items(projectId,priority DESC,updatedAt DESC,id);
  `)
}

export function initWorkboardAndModelHub(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workboard_items (
      id TEXT PRIMARY KEY, projectId TEXT, originThreadId TEXT NOT NULL,
      taskId TEXT UNIQUE, goalId TEXT UNIQUE, disposition TEXT NOT NULL,
      authorized INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1, details TEXT NOT NULL,
      waitReason TEXT, notBefore TEXT, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workboard_ready ON workboard_items(authorized, disposition, priority DESC, updatedAt);
    CREATE TABLE IF NOT EXISTS workboard_edits (
      itemId TEXT NOT NULL REFERENCES workboard_items(id), revision INTEGER NOT NULL,
      actor TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, createdAt TEXT NOT NULL,
      PRIMARY KEY (itemId, revision)
    );
    CREATE TABLE IF NOT EXISTS model_hub_channels (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, details TEXT NOT NULL,
      retryUntil INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_hub_routes (
      id TEXT PRIMARY KEY, channelId TEXT NOT NULL REFERENCES model_hub_channels(id),
      projectId TEXT, revision INTEGER NOT NULL, details TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_hub_scope ON model_hub_routes(projectId, channelId);
    CREATE TABLE IF NOT EXISTS model_hub_runs (
      runId TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      routeId TEXT NOT NULL REFERENCES model_hub_routes(id),
      channelId TEXT NOT NULL REFERENCES model_hub_channels(id),
      routeRevision INTEGER NOT NULL, channelRevision INTEGER NOT NULL,
      binding TEXT NOT NULL, reason TEXT NOT NULL, reservedAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_hub_runs_channel ON model_hub_runs(channelId, reservedAt);
    CREATE TABLE IF NOT EXISTS model_hub_calls (
      runId TEXT NOT NULL REFERENCES model_hub_runs(runId) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, startedAt INTEGER NOT NULL, reservedTokens INTEGER NOT NULL DEFAULT 0,
      totalTokens INTEGER, outcome TEXT NOT NULL,
      PRIMARY KEY (runId, ordinal)
    );
    CREATE TABLE IF NOT EXISTS subbot_roles (
      botId TEXT NOT NULL, projectScope TEXT NOT NULL, revision INTEGER NOT NULL,
      details TEXT NOT NULL, scheduleId TEXT, updatedAt TEXT NOT NULL,
      PRIMARY KEY(botId, projectScope)
    );
    CREATE TABLE IF NOT EXISTS subbot_role_revisions (
      botId TEXT NOT NULL, projectScope TEXT NOT NULL, revision INTEGER NOT NULL,
      details TEXT NOT NULL, reason TEXT NOT NULL, createdAt TEXT NOT NULL,
      PRIMARY KEY(botId, projectScope, revision)
    );
    CREATE TABLE IF NOT EXISTS subbot_role_runs (
      occurrenceId TEXT PRIMARY KEY REFERENCES automation_occurrences(id) ON DELETE CASCADE,
      botId TEXT NOT NULL, projectScope TEXT NOT NULL, roleRevision INTEGER NOT NULL,
      modelBinding TEXT NOT NULL, failedTools INTEGER NOT NULL, successfulTools INTEGER NOT NULL,
      finishedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS subbot_role_run_scope ON subbot_role_runs(botId, projectScope, roleRevision);
  `)
  if (!db.prepare('PRAGMA table_info(experience_records)').all().some(c => c.name === 'botId'))
    db.exec('ALTER TABLE experience_records ADD COLUMN botId TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS experience_bot_scope ON experience_records(botId, projectId, stage)')
}

export function initModelHubBackgroundCalls(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_hub_background_calls (
      sourceId TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT NOT NULL,
      channelId TEXT NOT NULL REFERENCES model_hub_channels(id), threadId TEXT,
      startedAt INTEGER NOT NULL, reservedTokens INTEGER NOT NULL,
      totalTokens INTEGER, outcome TEXT NOT NULL,
      PRIMARY KEY(sourceId, ordinal)
    );
    CREATE INDEX IF NOT EXISTS model_hub_background_channel ON model_hub_background_calls(channelId, startedAt);
    CREATE INDEX IF NOT EXISTS model_hub_background_thread ON model_hub_background_calls(threadId);
  `)
  if (!db.prepare('PRAGMA table_info(subbot_role_runs)').all().some(c => c.name === 'qualityJson'))
    db.exec('ALTER TABLE subbot_role_runs ADD COLUMN qualityJson TEXT')
}
