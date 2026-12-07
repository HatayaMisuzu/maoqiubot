import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pluginManifest } from '../server/plugins/manifest.ts';
import { skillMetadata } from '../server/plugins/files.ts';
import { excludedPackFile } from '../server/plugins/pack-files.ts';

const REQUIRED_GITIGNORE = ['dist/', 'build/', 'backups/', 'data/', '.env', '*.local.json'];
const FORBIDDEN_TRACKED = /^(?:dist|build|backups|data)\/|^(?:\.env(?:\..*)?)$|\.local\.json$/i;
const FORBIDDEN_PACK_TRACKED = /(?:^|\/)(?:__pycache__|\.venv|venv|node_modules)(?:\/|$)|\.pyc$/i;
const MAX_AGENTS_MD_BYTES = 1024;
const REQUIRED_PACKAGE_SCRIPTS = ['check', 'check:unused', 'check:invariants', 'format:check', 'test', 'test:e2e', 'package:desktop'];
const REQUIRED_CI_STEPS = [
  'npm run check',
  'npm run check:unused',
  'npm run check:invariants',
  'npm run format:check',
  'npm test',
  'npm run test:e2e',
  'node scripts/build-plugin-packs.mjs'
];
const PERSONAL_PATH_PATTERNS = [
  /[A-Za-z]:\\Users\\/i,
  /[A-Za-z]:\/Users\//i,
  /E:[\\/]xiaomaoqiu(?:-|\b)/i,
  /D:[\\/]DeepSeekHarness/i,
  /F:[\\/]MaoQiu_/i
];

function trackedFiles(root) {
  const output = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', windowsHide: true });
  return output.split(/\r?\n/u).filter(Boolean);
}

function parseControlledBackendIds(sourceText) {
  const start = /const\s+ids\s*=\s*\[/u.exec(sourceText);
  if (!start) return null;
  let depth = 0;
  let end = -1;
  for (let index = start.index + start[0].length - 1; index < sourceText.length; index++) {
    const ch = sourceText[index];
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) return null;
  const block = sourceText.slice(start.index + start[0].length, end);
  const result = [];
  for (const entry of block.matchAll(/\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/gu)) {
    result.push(`${entry[1]}/${entry[2]}`);
  }
  return result.sort();
}

export function checkGitignoreAndTracked(root, tracked) {
  const errors = [];
  const gitignorePath = join(root, '.gitignore');
  if (!existsSync(gitignorePath)) {
    errors.push('.gitignore is missing');
  } else {
    const lines = new Set(
      readFileSync(gitignorePath, 'utf8')
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(Boolean)
    );
    for (const required of REQUIRED_GITIGNORE) {
      if (!lines.has(required)) errors.push(`.gitignore must ignore "${required}"`);
    }
  }
  for (const file of tracked) {
    if (FORBIDDEN_TRACKED.test(file)) errors.push(`Forbidden artifact or local secret tracked in git: ${file}`);
    if (file.startsWith('plugins/packs/') && FORBIDDEN_PACK_TRACKED.test(file)) {
      errors.push(`Forbidden cache/dependency tracked inside plugin pack: ${file}`);
    }
  }
  return errors;
}

export function checkDesktopPackagingContract(root) {
  const errors = [];
  const packagerPath = join(root, 'scripts/package-desktop.mjs');
  const smokePath = join(root, 'scripts/smoke-closeout-desktop.mjs');
  for (const rel of ['scripts/package-desktop.mjs', 'scripts/smoke-closeout-desktop.mjs']) {
    const full = join(root, rel);
    if (!existsSync(full)) {
      errors.push(`Missing desktop packaging script: ${rel}`);
      continue;
    }
    const text = readFileSync(full, 'utf8');
    if (/\bagent-manager\.exe\b/iu.test(text)) {
      errors.push(`${rel} must not reference retired standalone binary agent-manager.exe`);
    }
  }
  if (existsSync(packagerPath)) {
    const text = readFileSync(packagerPath, 'utf8');
    for (const required of ['server/agent-models/index.ts', 'web-demo/agent-management.js', 'THIRD_PARTY_NOTICES.md']) {
      if (!text.includes(`'${required}'`)) {
        errors.push(`scripts/package-desktop.mjs must require runtime file "${required}"`);
      }
    }
  }
  if (existsSync(smokePath)) {
    const text = readFileSync(smokePath, 'utf8');
    if (!text.includes('resources/app/server/agent-models/index.ts')) {
      errors.push('scripts/smoke-closeout-desktop.mjs must verify native server/agent-models/index.ts');
    }
  }
  return errors;
}

export function checkPluginManifestsAndSkills(root) {
  const errors = [];
  const controlledDeclared = [];
  const packsRoot = join(root, 'plugins/packs');
  if (existsSync(packsRoot)) {
    const batches = readdirSync(packsRoot, { withFileTypes: true })
      .filter(item => item.isDirectory() && !item.name.startsWith('.') && !excludedPackFile(item.name))
      .map(item => item.name)
      .sort((a, b) => a.localeCompare(b));
    for (const batch of batches) {
      const batchDir = join(packsRoot, batch);
      for (const entry of readdirSync(batchDir, { withFileTypes: true }).filter(item => item.isDirectory() && !item.name.startsWith('.') && !excludedPackFile(item.name)).sort((a, b) => a.name.localeCompare(b.name))) {
        const pkgDir = join(batchDir, entry.name);
        const relPkg = `plugins/packs/${batch}/${entry.name}`;
        const licensePath = join(pkgDir, 'LICENSE');
        if (!existsSync(licensePath) || !readFileSync(licensePath, 'utf8').trim()) errors.push(`${relPkg} is missing non-empty LICENSE`);
        try {
          const manifest = pluginManifest(pkgDir);
          if (manifest.id !== entry.name) errors.push(`${relPkg}/plugin.json id "${manifest.id}" differs from folder "${entry.name}"`);
          if (manifest.controlledBackend) controlledDeclared.push(`${batch}/${entry.name}`);
          for (const skillDir of manifest.skills ?? []) {
            const skillPath = join(pkgDir, skillDir, 'SKILL.md');
            if (!existsSync(skillPath)) {
              errors.push(`${relPkg}: missing declared skill file ${skillDir}/SKILL.md`);
              continue;
            }
            const text = readFileSync(skillPath, 'utf8');
            skillMetadata(text, skillDir);
          }
        } catch (error) {
          errors.push(`${relPkg}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  for (const standalone of ['plugins/web', 'plugins/examples/pi-unit-conversion']) {
    const dir = join(root, standalone);
    if (!existsSync(dir)) continue;
    try {
      const manifest = pluginManifest(dir);
      for (const skillDir of manifest.skills ?? []) {
        const text = readFileSync(join(dir, skillDir, 'SKILL.md'), 'utf8');
        skillMetadata(text, skillDir);
      }
    } catch (error) {
      errors.push(`${standalone}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const backendPath = join(root, 'server/plugins/controlled-backend.ts');
  if (existsSync(backendPath)) {
    const whitelist = parseControlledBackendIds(readFileSync(backendPath, 'utf8'));
    if (!whitelist) {
      errors.push('Unable to parse controlled-backend whitelist ids in server/plugins/controlled-backend.ts');
    } else {
      const actual = [...controlledDeclared].sort();
      if (JSON.stringify(whitelist) !== JSON.stringify(actual)) {
        errors.push(`controlledBackend mismatch: manifests=${JSON.stringify(actual)} vs controlled-backend.ts=${JSON.stringify(whitelist)}`);
      }
    }
  }
  return errors;
}

export function checkScriptsAndCi(root) {
  const errors = [];
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) {
    errors.push('package.json is missing');
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    for (const script of REQUIRED_PACKAGE_SCRIPTS) {
      if (typeof pkg.scripts?.[script] !== 'string' || !pkg.scripts[script].trim()) {
        errors.push(`package.json is missing required script "${script}"`);
      }
    }
  }
  const ciPath = join(root, '.github/workflows/check.yml');
  if (!existsSync(ciPath)) {
    errors.push('.github/workflows/check.yml is missing');
  } else {
    const ci = readFileSync(ciPath, 'utf8');
    for (const step of REQUIRED_CI_STEPS) {
      if (!ci.includes(step)) errors.push(`.github/workflows/check.yml must run "${step}"`);
    }
  }
  return errors;
}

export function checkMarkdownHygiene(root, tracked) {
  const errors = [];
  const agentsPath = join(root, 'AGENTS.md');
  if (existsSync(agentsPath) && statSync(agentsPath).size > MAX_AGENTS_MD_BYTES) {
    errors.push(`AGENTS.md exceeds ${MAX_AGENTS_MD_BYTES} bytes (${statSync(agentsPath).size} B); move enforceable rules into code/tests/CI instead of prose`);
  }
  const repoDocs = tracked.filter(file =>
    file.endsWith('.md') &&
    !file.startsWith('plugins/packs/') &&
    file !== 'THIRD_PARTY_NOTICES.md'
  );
  for (const rel of repoDocs) {
    const full = join(root, rel);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const text = readFileSync(full, 'utf8');
    const stripped = text.replace(/```[\s\S]*?```/gu, '');
    for (const pattern of PERSONAL_PATH_PATTERNS) {
      if (pattern.test(text)) errors.push(`${rel} contains machine-specific absolute path matching ${pattern}`);
    }
    if (/(?:127\.0\.0\.1|localhost):4177\b/u.test(text)) {
      errors.push(`${rel} references stale port 4177 instead of default port 4317`);
    }
    if (/\bagent-manager\.exe\b/iu.test(text)) {
      errors.push(`${rel} references retired standalone binary agent-manager.exe`);
    }
    for (const match of stripped.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/gu)) {
      const rawTarget = match[1].trim().split(/\s+/u)[0];
      if (!rawTarget || /^(?:https?:|mailto:|#)/iu.test(rawTarget)) continue;
      const cleanTarget = rawTarget.split('#')[0].split('?')[0];
      if (!cleanTarget) continue;
      const resolved = resolve(dirname(full), cleanTarget);
      if (!existsSync(resolved)) {
        errors.push(`${rel} has broken relative link "${rawTarget}"`);
      }
    }
  }
  return errors;
}

export function checkScriptPorts(root, tracked) {
  const errors = [];
  for (const file of tracked) {
    if (!/^scripts\/.*\.(?:mjs|ts|ps1)$/iu.test(file) || file === 'scripts/check-repo-invariants.mjs') continue;
    const full = join(root, file);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    if (/\b4177\b/u.test(readFileSync(full, 'utf8'))) {
      errors.push(`${file} references stale port 4177 instead of default port 4317`);
    }
  }
  return errors;
}

export function checkRepoInvariants(root, options = {}) {
  const tracked = options.tracked ?? trackedFiles(root);
  const checkDocs = options.checkDocs ?? true;
  const errors = [
    ...checkGitignoreAndTracked(root, tracked),
    ...checkDesktopPackagingContract(root),
    ...checkPluginManifestsAndSkills(root),
    ...checkScriptsAndCi(root),
    ...checkScriptPorts(root, tracked),
    ...(checkDocs ? checkMarkdownHygiene(root, tracked) : [])
  ];
  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
  const checkDocs = !process.argv.includes('--no-docs');
  const result = checkRepoInvariants(root, { checkDocs });
  if (!result.ok) {
    for (const error of result.errors) process.stderr.write(`INVARIANT VIOLATION: ${error}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`Repo invariant checks passed (checkDocs=${checkDocs}).\n`);
  }
}
