import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db/index.ts';
import { createProjectSpec, updateProjectSpec } from '../server/subbots/specs.ts';
import {
  checkDesktopPackagingContract,
  checkGitignoreAndTracked,
  checkMarkdownHygiene,
  checkPluginManifestsAndSkills,
  checkRepoInvariants,
  checkScriptPorts
} from '../scripts/check-repo-invariants.mjs';

const repoRoot = resolve(import.meta.dirname, '..');

test('拦截已追踪脚本中的旧默认端口', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-ports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tracked = ['scripts/check-repo-invariants.mjs', 'scripts/self-update.mjs', 'scripts/nested/start.ts', 'scripts/start.ps1', 'scripts/current.ts'];
  for (const file of [...tracked, 'scripts/untracked.ts']) write(root, file, file.endsWith('current.ts') ? '4317' : '4177');
  assert.deepEqual(checkScriptPorts(root, tracked), tracked.slice(1, 4).map(file =>
    `${file} references stale port 4177 instead of default port 4317`));
});

function write(root, rel, content) {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

test('当前仓库通过完整结构、打包、插件清单、Skill、文档卫生与 CI 不变量检查', () => {
  const result = checkRepoInvariants(repoRoot);
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('拦截缺失 .gitignore 项、已追踪构建目录与插件缓存文件', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, '.gitignore', 'node_modules/\ndist/\n');
  const errors = checkGitignoreAndTracked(root, [
    'dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe',
    'backups/desktop-packages/old.zip',
    'plugins/packs/batch1/data-lab/__pycache__/x.pyc'
  ]);
  assert.ok(errors.some(e => e.includes('build/')));
  assert.ok(errors.some(e => e.includes('dist/Xiaomaoqiu-win32-x64')));
  assert.ok(errors.some(e => e.includes('backups/desktop-packages')));
  assert.ok(errors.some(e => e.includes('__pycache__')));
});

test('拦截桌面打包脚本重新引用已退役的 agent-manager.exe 或遗漏原生模块', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-pkg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'scripts/package-desktop.mjs', "const required = ['agent-manager.exe'];");
  write(root, 'scripts/smoke-closeout-desktop.mjs', "console.log('ok');");
  const errors = checkDesktopPackagingContract(root);
  assert.ok(errors.some(e => e.includes('agent-manager.exe')));
  assert.ok(errors.some(e => e.includes('server/agent-models/index.ts')));
});

test('拦截插件目录与 ID 不匹配、空 LICENSE、无效 SKILL.md 及受控后端白名单漂移', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-plugin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'plugins/packs/batch1/demo-pack/LICENSE', '   \n');
  write(
    root,
    'plugins/packs/batch1/demo-pack/plugin.json',
    JSON.stringify({
      id: 'wrong-id',
      name: 'Demo',
      version: '1.0.0',
      hostApi: 1,
      description: 'demo',
      controlledBackend: true,
      capabilities: ['tools', 'skills'],
      skills: ['skills/demo-skill']
    })
  );
  write(root, 'plugins/packs/batch1/demo-pack/skills/demo-skill/SKILL.md', '# missing frontmatter\n');
  write(root, 'server/plugins/controlled-backend.ts', "const ids = [['batch1', 'other-pack']];");
  const errors = checkPluginManifestsAndSkills(root);
  assert.ok(errors.some(e => e.includes('LICENSE')));
  assert.ok(errors.some(e => e.includes('wrong-id') || e.includes('SKILL.md')));
  assert.ok(errors.some(e => e.includes('controlledBackend mismatch')));
});

test('拦截文档中的本机绝对路径、错端口 4177、退役二进制、失效链接与 AGENTS.md 膨胀', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-docs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'AGENTS.md', 'x'.repeat(1200));
  write(
    root,
    'docs/sample.md',
    'Set path to C:/Users/Lenovo/.dsh, http://127.0.0.1:4177, agent-manager.exe, [missing](./does-not-exist.md).\n'
  );
  const errors = checkMarkdownHygiene(root, ['AGENTS.md', 'docs/sample.md']);
  assert.ok(errors.some(e => e.includes('AGENTS.md exceeds')));
  assert.ok(errors.some(e => e.includes('machine-specific absolute path')));
  assert.ok(errors.some(e => e.includes('4177')));
  assert.ok(errors.some(e => e.includes('agent-manager.exe')));
  assert.ok(errors.some(e => e.includes('broken relative link')));
});

test('项目规范类别变更时同步更新关联 Home record 的 kind（防止消融实验中反复出现的不同步回归）', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maoqiu-spec-kind-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const ts = new Date().toISOString();
  db.prepare('INSERT INTO projects(id,name,created_at) VALUES(?,?,?)').run('p1', 'Spec Kind Sync', ts);
  const created = createProjectSpec(
    db,
    'p1',
    { category: 'decision', title: 'Architecture choice', body: 'Use SQLite WAL.' },
    { author: 'owner', sourceKind: 'owner' }
  );
  assert.equal(db.prepare('SELECT kind FROM records WHERE id=?').get(created.homeRecordId).kind, 'decision');

  updateProjectSpec(
    db,
    created.id,
    { expectedVersion: 1, category: 'constraint', title: 'Updated constraint' },
    { author: 'owner', sourceKind: 'owner' }
  );
  assert.equal(db.prepare('SELECT kind FROM records WHERE id=?').get(created.homeRecordId).kind, 'requirement');

  updateProjectSpec(
    db,
    created.id,
    { expectedVersion: 2, category: 'decision', body: 'Back to decision.' },
    { author: 'owner', sourceKind: 'owner' }
  );
  assert.equal(db.prepare('SELECT kind FROM records WHERE id=?').get(created.homeRecordId).kind, 'decision');
});
