/** Evidence attached by host code after checking an actual result, never by JSON. */
export type VerifiedToolEvidence = {
  kind: 'artifact' | 'evidence' | 'state'
  identity: string
  digest: string
}

const verifiedResults = new WeakMap<object, readonly VerifiedToolEvidence[]>()

export function markVerifiedToolResult<T>(result: T, evidence: VerifiedToolEvidence | readonly VerifiedToolEvidence[]): T {
  if (result === null || typeof result !== 'object') throw new Error('Verified tool results must be objects')
  const items = Array.isArray(evidence) ? evidence : [evidence]
  if (!items.length || items.some(item => !['artifact', 'evidence', 'state'].includes(item.kind) ||
    !item.identity.trim() || !/^[a-f0-9]{64}$/i.test(item.digest))) throw new Error('Invalid verified tool evidence')
  verifiedResults.set(result, Object.freeze(items.map(item => Object.freeze({ ...item }))))
  return result
}

export function verifiedToolResultEvidence(result: unknown): readonly VerifiedToolEvidence[] {
  return result !== null && typeof result === 'object' ? verifiedResults.get(result) ?? [] : []
}
