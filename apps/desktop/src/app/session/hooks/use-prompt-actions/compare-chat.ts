import { randomUuid } from '@hermes/shared'

import { PROMPT_SUBMIT_REQUEST_TIMEOUT_MS } from '@/hermes'
import { textPart } from '@/lib/chat-messages'
import type { CompareModel } from '@/store/compare-models'
import { noteCompareChat } from '@/store/compare-models'
import type { ComposerAttachment } from '@/store/composer'
import { requestGatewayForAgent, retainGatewayForAgent } from '@/store/gateway'
import { getModelPreset, type ModelPreset, modelPresetServiceTier } from '@/store/model-presets'
import { noteDesktopChatSession } from '@/store/native-notifications'
import { captureCompareWorkspace, type CompareWorkspace } from '@/store/new-chat-worktree-cloud'
import { type AgentProfileRoute, isLegacyNewChatProfile } from '@/store/profile'
import { $terminalBackend } from '@/store/session'
import { isSessionRemote } from '@/store/session-states'
import { broadcastSessionsChanged } from '@/store/session-sync'

import type { ClientSessionState } from '../../../types'
import { markSessionCreatedThisRun } from '../use-session-actions/created-this-run'
import { newChatSendCwd, newChatSendOwner } from '../use-session-actions/new-chat-send-target'
import {
  createGatewaySessionForSend,
  preparePendingProjectForCreate,
  settlePendingProjectAfterCreate
} from '../use-session-actions/pending-project-create'
import { workspaceCreateParams } from '../use-session-actions/session-create-request-workspace'
import { upsertOptimisticSession } from '../use-session-actions/utils'

import type { GatewayRequest } from './utils'

/**
 * One background chat of a comparison ("same prompt, several models", after T3 Code): created on
 * its model, in its own sandbox or worktree when applicable, listed at once, and sent the same
 * first message. It never opens and never touches the chat on screen: its Inbox card is the way in.
 */

/** Where every chat of one comparison works, read once at the send (the base before any chat's
 *  worktree consumes the folder's picked base). */
export interface CompareTarget {
  compareWorkspace: CompareWorkspace
  cwd: string
  profile: string
  route: AgentProfileRoute | null
}

export function captureCompareTarget(): CompareTarget {
  const cwd = newChatSendCwd()
  const { profile, route } = newChatSendOwner()

  return {
    compareWorkspace: captureCompareWorkspace(cwd, route, profile),
    cwd,
    profile,
    route: route && Object.freeze({ ...route })
  }
}

export type UploadAttachment = (
  attachment: ComposerAttachment,
  opts: {
    backendCwd?: null | string
    remote: boolean
    requestGateway: GatewayRequest
    sessionId: string
    storedSessionId?: null | string
    terminalBackend?: string
  }
) => Promise<ComposerAttachment>

export interface CompareChatDeps {
  requestGateway: GatewayRequest
  updateSessionState: (
    sessionId: string,
    updater: (state: ClientSessionState) => ClientSessionState,
    storedSessionId?: null | string
  ) => unknown
  uploadAttachment: UploadAttachment
}

export interface CompareChatInput extends CompareTarget {
  attachments: readonly ComposerAttachment[]
  /** The model's name as the Inbox card shows it. */
  label: string
  model: CompareModel
  /** The message as typed (terminal selections already frozen in), before attachment refs. */
  text: string
}

/**
 * `session.create` params for one model: the send's own params with the composer's model and its
 * per-model options swapped for this model and the options remembered for it (the preset the model
 * menu restores when the model is picked), since another model's effort level may not exist here.
 */
export function compareCreateParams(
  base: Record<string, unknown>,
  { model, provider }: CompareModel,
  preset: ModelPreset
): Record<string, unknown> {
  const {
    fast: _fast,
    model: _model,
    provider: _provider,
    reasoning_effort: _effort,
    service_tier: _tier,
    ...rest
  } = base

  return {
    ...rest,
    model,
    ...(provider ? { provider } : {}),
    ...(preset.effort ? { reasoning_effort: preset.effort } : {}),
    ...(preset.fast !== undefined ? { fast: preset.fast } : {}),
    ...(modelPresetServiceTier(preset) === 'ultrafast' ? { service_tier: 'ultrafast' } : {})
  }
}

/** The prompt text as the ordinary send builds it: attachment refs above the typed words. */
export function compareMessageText(attachments: readonly ComposerAttachment[], text: string): string {
  const refs = attachments
    .map(attachment => attachment.refText)
    .filter(Boolean)
    .join('\n')

  return (
    [refs, text].filter(Boolean).join('\n\n') ||
    (attachments.some(attachment => attachment.kind === 'image') ? 'What do you see in this image?' : '')
  )
}

function ownerRequest(route: AgentProfileRoute | null, fallback: GatewayRequest): GatewayRequest {
  if (!route) {
    return fallback
  }

  return <T>(method: string, params?: Record<string, unknown>, timeoutMs?: number) =>
    requestGatewayForAgent<T>(route.connectionId, route.profile, method, params, timeoutMs)
}

const needsStaging = (attachment: ComposerAttachment) =>
  Boolean(attachment.path) && (attachment.kind === 'image' || attachment.kind === 'file')

/** Creates the chat and sends its first message; resolves to its stored id. Throws on any failure
 *  (the caller names the model in the toast). */
export async function startCompareChat(input: CompareChatInput, deps: CompareChatDeps): Promise<string> {
  const { model, profile, route } = input
  // Read before the first await: the chat that opens settles (and disarms) the armed project.
  const pendingProject = preparePendingProjectForCreate(route, profile)
  const { params: base, sessionCwd } = await workspaceCreateParams({
    compare: input.compareWorkspace,
    cwd: input.cwd,
    legacyProfileIntent: isLegacyNewChatProfile(profile),
    profile,
    route
  })

  const params = {
    ...compareCreateParams(base, model, getModelPreset(model.provider, model.model)),
    ...(pendingProject.requestedProjectId ? { project_id: pendingProject.requestedProjectId } : {}),
    request_id: randomUuid()
  }

  const release = route ? await retainGatewayForAgent(route.connectionId, route.profile) : () => undefined

  try {
    const created = await createGatewaySessionForSend(route, params, deps.requestGateway, pendingProject)
    const stored = created.stored_session_id

    if (!stored) {
      throw new Error('The new chat did not return a stored id.')
    }

    noteCompareChat(stored, input.label)
    markSessionCreatedThisRun(stored)
    upsertOptimisticSession(created, stored, null, input.text || null, null, undefined, route)
    settlePendingProjectAfterCreate(pendingProject, stored, true)
    broadcastSessionsChanged()
    await submitFirstMessage(created.session_id, stored, sessionCwd, input, deps)

    return stored
  } finally {
    release()
  }
}

async function submitFirstMessage(
  runtimeId: string,
  stored: string,
  sessionCwd: string,
  input: CompareChatInput,
  deps: CompareChatDeps
): Promise<void> {
  const request = ownerRequest(input.route, deps.requestGateway)
  const synced: ComposerAttachment[] = []

  // Each chat stages its own copy: an attachment belongs to the session it was attached to.
  for (const attachment of input.attachments) {
    synced.push(
      needsStaging(attachment)
        ? await deps.uploadAttachment(attachment, {
            backendCwd: sessionCwd,
            remote: isSessionRemote(stored),
            requestGateway: request,
            sessionId: runtimeId,
            storedSessionId: stored,
            terminalBackend: $terminalBackend.get()
          })
        : attachment
    )
  }

  const images = synced
    .filter(attachment => attachment.kind === 'image' && attachment.mime && attachment.path)
    .map(attachment => ({ mime: attachment.mime!, path: attachment.path! }))

  // The chat's cached state carries the message, so opening its card paints it at once (the same
  // seed Quick Entry's new chat gets) and its card reads as working.
  const firstMessageId = `user-${runtimeId}`

  deps.updateSessionState(
    runtimeId,
    state => ({
      ...state,
      messages: [
        ...state.messages,
        { id: firstMessageId, parts: [textPart(input.text)], role: 'user', timestamp: Date.now() / 1000 }
      ],
      awaitingResponse: true,
      busy: true,
      turnStartedAt: state.turnStartedAt ?? Date.now()
    }),
    stored
  )

  try {
    await request(
      'prompt.submit',
      {
        session_id: runtimeId,
        submission_id: randomUuid(),
        text: compareMessageText(synced, input.text),
        ...(images.length ? { attachments: images } : {})
      },
      PROMPT_SUBMIT_REQUEST_TIMEOUT_MS
    )
  } catch (error) {
    // A refused prompt leaves no turn behind, so its bubble and spinner go too.
    deps.updateSessionState(
      runtimeId,
      state => ({
        ...state,
        messages: state.messages.filter(message => message.id !== firstMessageId),
        awaitingResponse: false,
        busy: false,
        turnStartedAt: null
      }),
      stored
    )

    throw error
  }

  noteDesktopChatSession(runtimeId)
}
