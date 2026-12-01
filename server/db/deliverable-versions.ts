import type { DatabaseSync } from 'node:sqlite'

export function initDeliverableVersions(db: DatabaseSync) {
  const columns = 'id,projectId,taskId,runId,botId,format,title,filename,version,attachmentId,localPath,sourceRefsJson,verificationJson,status,createdAt,updatedAt'
  const schema = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='deliverables'").get()?.sql)
  if (!schema.includes("'pptx'")) {
    db.exec(`
      ALTER TABLE deliverables RENAME TO deliverables_v15;
      CREATE TABLE deliverables(
        id TEXT PRIMARY KEY,
        projectId TEXT REFERENCES projects(id),
        taskId TEXT REFERENCES tasks(id),
        runId TEXT REFERENCES runs(id),
        botId TEXT NOT NULL,
        format TEXT NOT NULL CHECK(format IN ('md','docx','pdf','xlsx','html','pptx')),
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
      INSERT INTO deliverables(${columns}) SELECT ${columns} FROM deliverables_v15;
      DROP TABLE deliverables_v15;
      CREATE INDEX deliverables_project ON deliverables(projectId, updatedAt DESC);
      CREATE INDEX deliverables_task ON deliverables(taskId, updatedAt DESC);
      CREATE INDEX deliverables_bot ON deliverables(botId, updatedAt DESC);
    `)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS deliverable_versions(
      deliverableId TEXT NOT NULL REFERENCES deliverables(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      botId TEXT NOT NULL,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      attachmentId TEXT REFERENCES attachments(id),
      sourceRefsJson TEXT NOT NULL,
      verificationJson TEXT NOT NULL,
      sourceJson TEXT,
      createdAt TEXT NOT NULL,
      PRIMARY KEY(deliverableId, version)
    );
    INSERT OR IGNORE INTO deliverable_versions(
      deliverableId,version,botId,title,filename,attachmentId,sourceRefsJson,verificationJson,createdAt
    )
    SELECT id,version,botId,title,filename,attachmentId,sourceRefsJson,verificationJson,updatedAt FROM deliverables;
  `)
}
