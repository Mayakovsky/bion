import { BaseAdapter } from './baseAdapter.js'

/**
 * DesktopAdapter — the architect agent. wake_mode=user_initiated: Desktop reads its inbox at
 * session start (filesystem-first; MCP is convenience only, never load-bearing).
 */
export class DesktopAdapter extends BaseAdapter {
  /** `id` selects the Desktop identity (`desktop`, or a second one such as `desktop2`); default `desktop`. */
  constructor(opts: { mailRoot?: string; id?: string } = {}) {
    super({
      id: opts.id ?? 'desktop',
      capabilities: ['architect', 'spec-author', 'review'],
      wakeMode: 'user_initiated',
      mailRoot: opts.mailRoot,
    })
  }
}
