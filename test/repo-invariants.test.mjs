import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  checkDesktopPackagingContract,
  checkGitignoreAndTracked,
  checkMarkdownHygiene,
  checkPluginManifestsAndSkills,
  checkRepoInvariants
} from '../scripts/check-repo-invariants.mjs';

const repoRoot = resolve(import.meta.dirname, '..');

function write(root, rel, content) {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

test('当前仓库通过核心结构、打包、插件清单、Skill 与 CI 不变量检查', () => {
  const result = checkRepoInvariants(repoRoot, { checkDocs: false });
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

test('拦截插件目录与 ID 不匹配、无效 SKILL.md 及受控后端白名单漂移', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-plugin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'plugins/packs/batch1/demo-pack/LICENSE', 'MIT');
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
  assert.ok(errors.some(e => e.includes('wrong-id') || e.includes('SKILL.md')));
  assert.ok(errors.some(e => e.includes('controlledBackend mismatch')));
});

test('拦截文档中的本机绝对路径、错端口 4177 与失效相对链接', t => {
  const root = mkdtempSync(join(tmpdir(), 'maoqiu-inv-docs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(
    root,
    'docs/sample.md',
    'Set path to C:/Users/Lenovo/.dsh and http://127.0.0.1:4177 and [missing](./does-not-exist.md).\n'
  );
  const errors = checkMarkdownHygiene(root, ['docs/sample.md']);
  assert.ok(errors.some(e => e.includes('machine-specific absolute path')));
  assert.ok(errors.some(e => e.includes('4177')));
  assert.ok(errors.some(e => e.includes('broken relative link')));
});
