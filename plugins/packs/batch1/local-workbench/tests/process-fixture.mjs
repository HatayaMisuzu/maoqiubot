import { spawn } from 'node:child_process';
const mode = process.argv[2];
if (mode === 'ok') { console.log('workbench-ok'); console.error('diagnostic'); }
else if (mode === 'large') process.stdout.write('x'.repeat(100000));
else if (mode === 'exit') process.exit(7);
else if (mode === 'env') console.log(Object.keys(process.env).filter(x => /TOKEN|KEY|SECRET|COOKIE/.test(x)).join(','));
else if (mode === 'tree') {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  console.log('child:' + child.pid); setInterval(() => {}, 1000);
}
else setInterval(() => {}, 1000);
