import { atom } from 'nanostores'

/**
 * True while this window's primary chat shows a new chat's landing (app/chat/landing-workspace.tsx).
 * The landing names the project, folder, branch and approval mode itself, so the status bar drops
 * its own workspace and approval chips meanwhile. Window presentation only; never persisted.
 */
export const $newChatLandingShown = atom(false)
