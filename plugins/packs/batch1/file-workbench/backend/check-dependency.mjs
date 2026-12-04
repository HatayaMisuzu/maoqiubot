import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
export function checkPython(command='python3') {
  const found=spawnSync(command,['-I','-B','-c','import json,sys; print(json.dumps({"version":list(sys.version_info[:3]),"supported":sys.version_info >= (3,12)}))'],{encoding:'utf8',timeout:5000,windowsHide:true});
  if (found.error || found.status!==0) throw Error('DEPENDENCY_MISSING: Python >=3.12 required; install via trusted official distribution; nothing was installed');
  const data=JSON.parse(found.stdout);
  if (!data.supported) throw Error('DEPENDENCY_UNSUPPORTED: Python >=3.12 required');
  return data;
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {console.log(JSON.stringify(checkPython(process.argv[2]??'python3')))} catch(error) {console.error(error.message);process.exitCode=1}
}
