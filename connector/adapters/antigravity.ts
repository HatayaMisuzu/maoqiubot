import {Acp} from './acp.ts'

export class Antigravity extends Acp {
  // Verify the native workspace scope against session/list before loading or acting on a session.
  protected override readonly verifySessionScope=true
  // A cold ACP session may initialize auth and model inventory before responding.
  protected override readonly sessionSetupTimeout=120_000
}
