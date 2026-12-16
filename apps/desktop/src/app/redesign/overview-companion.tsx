import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { ClientSessionState } from '@/app/types'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $sessionStates } from '@/store/session-states'
import { $listeningChats } from '@/store/voice-listening'

import coding from './companion-stills/coding.webp?inline'
import computer from './companion-stills/computer.webp?inline'
import done from './companion-stills/done.webp?inline'
import idle from './companion-stills/idle.webp?inline'
import listeningStill from './companion-stills/listening.webp?inline'
import multi from './companion-stills/multi.webp?inline'
import research from './companion-stills/research.webp?inline'
import sleep from './companion-stills/sleep.webp?inline'
import thinking from './companion-stills/thinking.webp?inline'
import waiting from './companion-stills/waiting.webp?inline'
import type { OverviewStatus } from './overview-status'

export function companionPose(status: OverviewStatus, tools: readonly string[], listening: boolean) {
  if (status === 'offline') {
    return 'sleep'
  }
  if (listening) {
    return 'listening'
  }
  if (status === 'needs-you') {
    return 'waiting'
  }
  if (status === 'ready') {
    return 'idle'
  }
  if (status === 'background' || tools.length > 1) {
    return 'multi'
  }
  const tool = tools[0] ?? ''
  if (/delegate_task|work_thread/.test(tool)) {
    return 'multi'
  }
  if (/computer_use|browser|drive_preview/.test(tool)) {
    return 'computer'
  }
  if (/web_|search|read_file|extract|vision_analyze/.test(tool)) {
    return 'research'
  }
  return tool || status === 'working' ? 'coding' : 'thinking'
}

type Pose = ReturnType<typeof companionPose> | 'done'

// Frame zero of each local loop. No fetch or visibility callback is needed to pick the first frame.
const stills: Record<Pose, string> = {
  coding,
  computer,
  done,
  idle,
  listening: listeningStill,
  multi,
  research,
  sleep,
  thinking,
  waiting
}

export function activeTools(messages: ClientSessionState['messages']) {
  const tools: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user') {
      break
    }
    for (const part of message.parts) {
      if (part.type === 'tool-call' && part.result === undefined) {
        tools.push(part.toolName)
      }
      if (tools.length === 2) {
        return tools
      }
    }
  }
  return tools
}

function usePose(pose: Pose, interrupted: boolean) {
  const [shown, setShown] = useState<Pose>(pose)
  useLayoutEffect(() => {
    setShown(previous =>
      pose === 'idle' && !interrupted && ['coding', 'computer', 'research', 'multi', 'thinking'].includes(previous)
        ? 'done'
        : pose
    )
    if (pose !== 'idle') {
      return
    }
    const rest = window.setTimeout(() => setShown('sleep'), 300000)
    const reset = window.setTimeout(() => setShown('idle'), 3600)
    return () => {
      window.clearTimeout(rest)
      window.clearTimeout(reset)
    }
  }, [pose, interrupted])
  return shown
}

function useVisibleMotion() {
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined' || !window.matchMedia) {
      return
    }
    const doc = node.ownerDocument
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let seen = false
    const update = () => setVisible(seen && !reduced.matches && doc.visibilityState === 'visible')
    const observer = new IntersectionObserver(([entry]) => {
      seen = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0
      update()
    })
    observer.observe(node)
    doc.addEventListener('visibilitychange', update)
    reduced.addEventListener('change', update)
    return () => {
      observer.disconnect()
      doc.removeEventListener('visibilitychange', update)
      reduced.removeEventListener('change', update)
    }
  }, [])
  return { ref, visible }
}

function Motion({ pose }: { pose: Pose }) {
  const [last, setLast] = useState<null | Pose>(null)
  const [failed, setFailed] = useState<null | Pose>(null)
  if (failed === pose) {
    return null
  }
  const clips: Pose[] = last && last !== pose ? [last, pose] : [pose]
  return (
    <>
      {clips.map(clip => (
        <video
          autoPlay
          className="portal-companion-clip"
          data-transition={last && last !== clip ? 'crossfade' : undefined}
          disablePictureInPicture
          key={clip}
          loop
          muted
          onAnimationEnd={() => {
            if (clip === pose) {
              setLast(clip)
            }
          }}
          onError={() => {
            setFailed(clip)
            setLast(null)
          }}
          onPlaying={event => {
            event.currentTarget.dataset.playing = 'true'
            if (!last && clip === pose) {
              setLast(clip)
            }
          }}
          playsInline
          src={`${import.meta.env.BASE_URL}companion/${clip}.webm`}
        />
      ))}
    </>
  )
}

interface Props {
  focusedId: null | string
  runtimeId: null | string
  status: OverviewStatus
}

export function OverviewCompanion({
  name,
  profile,
  ...props
}: Props & { name: string; profile: null | string | undefined }) {
  return (!profile || profile === 'default') && name === 'Hermes' ? <AnimatedCompanion {...props} /> : null
}

function AnimatedCompanion({ focusedId, runtimeId, status }: Props) {
  const { ref, visible } = useVisibleMotion()
  const listening = useStoreSelector($listeningChats, chats => chats.some(id => id === runtimeId || id === focusedId))
  const activity = useStoreSelector($sessionStates, states => {
    const state =
      (runtimeId && states[runtimeId]) ||
      (focusedId ? Object.values(states).find(row => row.storedSessionId === focusedId) : undefined)
    if (state?.interrupted) {
      return 'interrupted'
    }
    if (!state?.messages?.length || status === 'ready') {
      return ''
    }
    return activeTools(state.messages).join('\u0000')
  })
  const interrupted = activity === 'interrupted'
  const pose = usePose(
    companionPose(status, activity && !interrupted ? activity.split('\u0000') : [], listening),
    interrupted
  )
  return (
    <span aria-hidden className="portal-companion" data-pose={pose} ref={ref}>
      <img alt="" className="portal-companion-still" decoding="sync" key={pose} src={stills[pose]} />
      {visible && <Motion pose={pose} />}
    </span>
  )
}
