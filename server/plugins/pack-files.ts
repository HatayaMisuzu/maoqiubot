import { tree } from './files.ts'

// The offline library and downloadable archives must install identical bytes.
export const excludedPackFile = (name:string) => /^(?:tests?|__pycache__|\.tools|\.work|\.test-.*|\.venv|venv|node_modules|coverage|.*\.(?:pyc|exe|dll|sqlite|db))$/i.test(name)
export const packFiles = (path:string) => new Map([...tree(path,excludedPackFile)].map(([name,bytes]):[string,Buffer]=>{
  // Git checkout line endings must not produce different archives/digests on Windows and CI.
  if(!bytes.includes(0)){
    try{
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
      return [name,Buffer.from(text.replace(/\r\n/g,'\n'))]
    }catch{}
  }
  return [name,bytes]
}).sort(([a],[b])=>a<b?-1:a>b?1:0))
