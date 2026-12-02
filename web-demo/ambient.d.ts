declare module '/vendor/markdown-it.mjs' {
  const MarkdownIt: any
  export default MarkdownIt
}

interface MaoqiuDialogElement extends HTMLDialogElement {
  _removeCancelGuard?: (() => void) | null
}

interface Document {
  getElementById(elementId: 'dialog' | 'confirm-dialog' | 'palette'): MaoqiuDialogElement | null
  getElementById(elementId: 'input'): HTMLTextAreaElement | null
}
