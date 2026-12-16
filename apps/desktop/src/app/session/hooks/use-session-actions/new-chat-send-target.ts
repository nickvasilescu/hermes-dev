import { resolveFreshDraftCwd } from '@/store/fresh-draft-cwd'
import {
  $activeGatewayProfile,
  $newChatProfile,
  type AgentProfileRoute,
  normalizeProfileKey,
  resolveNewChatOwnerRoute
} from '@/store/profile'

/**
 * Where a new chat's send works and who owns it, read at the send. Shared by the ordinary first
 * send and a comparison's background chats, so every chat of one comparison starts from the same
 * folder and owner as the chat that opens.
 */

/** An explicit one-shot workspace target (null → detached, string → that folder) wins; otherwise
 *  the live cwd, then the project-aware default (resolveNewSessionCwd — Home unless a default
 *  project dir is configured). Home is an explicit detached scope: do not let a stale live cwd from
 *  the previously selected project leak into this new session (#84220). */
export function newChatSendCwd(): string {
  return resolveFreshDraftCwd()
}

/** The exact owner of the create: an explicit agent route, else the profile the draft was made on. */
export function newChatSendOwner(): { profile: string; route: AgentProfileRoute | null } {
  return {
    profile: $newChatProfile.get() || normalizeProfileKey($activeGatewayProfile.get()),
    route: resolveNewChatOwnerRoute()
  }
}
