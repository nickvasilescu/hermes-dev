import { useStore } from '@nanostores/react'
import { type ReactNode, useMemo } from 'react'

import { LandingGreeting } from '@/app/discovery/starter-ideas'
import { $introHoldsThread } from '@/components/onboarding/first-run/intro'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $checkInDue } from '@/store/check-in'
import { $introView } from '@/store/onboarding-intro'
import { $setupGuideOnboarding } from '@/store/shell-policy'
import { usePortalShell } from '@/store/shell-variant'
import { $landingMoment } from '@/store/starter-ideas'
import { $signUpRequired } from '@/store/visitor-access'
import { isMainWindow } from '@/store/windows'

import type { ComposerTarget } from './composer/focus'

/** Classic's first-run intro on the main window's primary chat; the redesign's setup guide
 *  replaces it, so none of it holds the thread or marks the guide as arrived there. */
export function useClassicIntro(isPrimary: boolean) {
  const setupGuide = useStore($setupGuideOnboarding)
  const classicPrimary = !setupGuide && isPrimary && isMainWindow()
  const introHoldsThread = useStore($introHoldsThread) && classicPrimary
  const guideStarted = useStoreSelector($introView, view => view === 'intro' || view === 'ended') && !setupGuide

  return { classicPrimary, guideStarted, introHoldsThread }
}

export function useChatLanding(
  showIntro: boolean,
  onboarding: boolean,
  setup: boolean,
  personality?: string,
  seed?: number
) {
  const enabled = usePortalShell()
  const centered = enabled && showIntro && !onboarding && !setup

  return { centered, intro: showIntro && !centered ? { personality, seed } : undefined }
}

/** A newcomer's welcome or due check-in heads the landing; otherwise the new chat's own question
 *  does (landing-workspace.tsx), as T3 Code's "What should we work on?" replaces a greeting. */
export function useNewcomerHeading(): boolean {
  const moment = useStore($landingMoment)
  const checkIn = useStore($checkInDue)

  return moment === 'first' || (moment !== null && checkIn)
}

interface ComposerLanding {
  /** What the landing lays above the composer: a newcomer's greeting. */
  around?: { above: ReactNode }
  /** The composer waits for a connection, except a visitor's who must sign up: what they send is
   *  held, never sent. */
  disabled: boolean
}

/** The composer's part in the primary chat's centred landing. */
export function useComposerLanding(
  centered: boolean,
  primary: boolean,
  target: ComposerTarget,
  gatewayOpen: boolean
): ComposerLanding {
  const signUpRequired = useStore($signUpRequired)
  const newcomer = useNewcomerHeading()
  const landing = centered && primary

  const around = useMemo(
    () => (landing ? { above: newcomer ? <LandingGreeting target={target} /> : null } : undefined),
    [landing, newcomer, target]
  )

  return { around, disabled: !gatewayOpen && !signUpRequired }
}
