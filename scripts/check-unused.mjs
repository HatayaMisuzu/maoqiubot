import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, 'tsconfig.json');
if (!configPath) throw new Error('找不到 tsconfig.json');
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n'));
const config = ts.parseJsonConfigFileContent(configFile.config, ts.sys, process.cwd());
if (config.errors.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(config.errors, {
    getCanonicalFileName: file => file,
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getNewLine: () => ts.sys.newLine
  }));
  process.exitCode = 1;
} else {
  const sourceFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: process.cwd(), encoding: 'utf8'
  }).split(/\r?\n/u).filter(file => /\.(?:[cm]?js)$/iu.test(file));
  const program = ts.createProgram({
    rootNames: [...config.fileNames, ...sourceFiles],
    options: {
      ...config.options,
      allowJs: true,
      checkJs: true,
      noEmit: true,
      noUnusedLocals: true,
      noUnusedParameters: true
    }
  });
  const unusedCodes = new Set([6133, 6192, 6196, 6198, 6199]);
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(diagnostic => unusedCodes.has(diagnostic.code));
  if (diagnostics.length) {
    process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: file => file,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getNewLine: () => ts.sys.newLine
    }));
    process.exitCode = 1;
  } else {
    process.stdout.write(`Unused declaration check passed (${sourceFiles.length} JS/CJS/MJS files plus TypeScript sources).\n`);
  }
}
