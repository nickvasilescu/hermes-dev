import { queryAllVisible } from '@/components/pane-shell/pane-visibility'

// Split panes and inactive tabs can all have a stack, including empty hosts.
// Match the runtime, and never transfer focus straight to a decision button.
export function findSessionApprovalStack(sessionId: string | null) {
  if (!sessionId) {
    return null
  }
  return (
    queryAllVisible<HTMLElement>('[data-approval-stack]').find(stack => stack.dataset.sessionId === sessionId) ?? null
  )
}
