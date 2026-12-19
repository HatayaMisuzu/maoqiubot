export type CodexProviderMode = 'official' | 'native'
export type WorkbenchTheme = 'light' | 'dark'
export type NativeAdapterKey = 'codex' | 'dsh' | 'hermes' | 'antigravity'

export interface DesktopInstanceSaveInput {
  adapterKey: NativeAdapterKey
  id: string
  name: string
  command: string
  workspaceRef: string
  profileId: string
  configurationHome?: string
  codexProviderMode?: CodexProviderMode
  sourceId?: string
}

export interface DesktopCodexProviderInput {
  instanceId: string
  codexProviderMode: CodexProviderMode
  confirmationToken?: string
}

export interface DesktopHermesProbeInput {
  instanceId?: string
  name?: string
  command: string
  configurationHome: string
  profileId: string
  found?: boolean
}

export interface DesktopWorktreeInput {
  sourceId: string
  instanceId: string
}

export interface DesktopMonitorOptions {
  days?: number
}

export interface MaoqiuDesktopBridge {
  settings(): Promise<any>
  saveInstance(value: DesktopInstanceSaveInput): Promise<any>
  setCodexProvider(value: DesktopCodexProviderInput): Promise<any>
  discoverHermes(): Promise<{ editable: boolean; candidates: any[] }>
  probeHermes(value: DesktopHermesProbeInput): Promise<{ status: string; detail: string }>
  discoverAntigravity(): Promise<{ editable: boolean; candidates: any[] }>
  probeAntigravity(value: DesktopHermesProbeInput): Promise<{ status: string; detail: string }>
  createWorktree(value: DesktopWorktreeInput): Promise<any>
  restartConnector(): Promise<any>
  agentMonitor(options?: DesktopMonitorOptions): Promise<any>
  agentQuota(instanceId: string): Promise<any>
  setTheme(theme: WorkbenchTheme): Promise<void>
}

declare global {
  interface Window {
    maoqiuDesktop?: MaoqiuDesktopBridge
  }
}

declare module '/vendor/markdown-it.mjs' {
  const MarkdownIt: any
  export default MarkdownIt
}
