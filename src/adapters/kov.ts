import { BaseAdapter } from './baseAdapter.js'

/**
 * KovAdapter — the implementer agent. wake_mode=auto: Kov reads/writes its mailbox via native
 * local filesystem with NO MCP dependence in the executing lane.
 */
export class KovAdapter extends BaseAdapter {
  /** `id` selects the implementer instance (`kov`, or a second one such as `kov2`); default `kov`. */
  constructor(opts: { mailRoot?: string; id?: string } = {}) {
    super({
      id: opts.id ?? 'kov',
      capabilities: ['implementer', 'terminal', 'commit'],
      wakeMode: 'auto',
      mailRoot: opts.mailRoot,
    })
  }
}
