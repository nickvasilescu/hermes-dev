import { atom } from 'nanostores'

// Only the owning composer's live mic state, never audio or transcripts.
export const $listeningChats = atom<readonly string[]>([])

export function retainListeningChat(id: string) {
  $listeningChats.set([...$listeningChats.get(), id])
  return () => {
    const current = $listeningChats.get()
    $listeningChats.set(current.filter((_, i) => i !== current.indexOf(id)))
  }
}
