/** Clipboard state belongs to one focused controller, not to a computer or a watching stream. */
type Desktop = NonNullable<Window['hermesDesktop']>
type Remote = NonNullable<Desktop['orgoStream']>
type CopyGesture = 'ambiguous' | 'click' | 'copy'

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export class RelayClipboard {
  private revision = 0
  private previous: Promise<string | undefined>
  private copying: { gesture: CopyGesture; done: Promise<boolean> } | null = null

  constructor(
    private readonly grant: string,
    private readonly local: Desktop,
    private readonly remote: Remote,
    private readonly report: (message: string) => void
  ) {
    // Establish a baseline without replacing the user's clipboard just by opening the screen.
    this.previous = remote.readClipboard(grant).catch(() => undefined)
  }

  dispose() {
    this.revision++
  }

  // Viewer grants can't subscribe to clipboard=1. Check after a copy/cut gesture, or a click
  // on a remote Copy button/menu. Coalesce clicks; don't poll the computer while it's idle.
  observe(gesture: CopyGesture) {
    if (gesture === 'click' && this.copying && this.copying.gesture !== 'click') {
      return
    }
    const revision = ++this.revision
    const done = this.pull(revision, gesture).then(
      () => true,
      () => {
        if (gesture === 'copy' && revision === this.revision) {
          this.report('Could not copy text from the computer.')
        }
        // A gesture that may not have copied anything shouldn't disable pasting from the Mac.
        return gesture !== 'copy'
      }
    )
    this.copying = { gesture, done }
    void done.then(() => {
      if (this.copying?.done === done) {
        this.copying = null
      }
    })
  }

  async upload(pasted?: string): Promise<boolean> {
    const revision = this.revision
    // A native Paste event's snapshot predates any in-flight copy. Read again once it settles.
    const copying = this.copying
    if (copying && !(await copying.done)) {
      return false
    }
    if (revision !== this.revision) {
      return false
    }
    const mine = ++this.revision
    try {
      const text = (copying || !pasted ? await this.local.readClipboard() : pasted).replace(/\r\n?/g, '\n')
      if (!text || mine !== this.revision) {
        return false
      }
      if (new TextEncoder().encode(text).length > 256 * 1024) {
        this.report('The computer accepts up to 256 KiB of text per paste.')
        return false
      }
      await this.remote.writeClipboard(this.grant, text)
      if (mine !== this.revision) {
        return false
      }
      this.previous = Promise.resolve(text)
      return true
    } catch {
      if (mine === this.revision) {
        this.report('Could not paste text into the computer. Try again.')
      }
      return false
    }
  }

  private async pull(revision: number, gesture: CopyGesture) {
    const previous = await this.previous
    const explicit = gesture === 'copy'
    // The HID packet goes over WebRTC and the clipboard request over HTTPS. Either can win.
    const delays = gesture === 'click' ? [120] : [65, 140, 300]
    for (const [attempt, delay] of delays.entries()) {
      await wait(delay)
      if (revision !== this.revision) {
        return
      }
      const text = await this.remote.readClipboard(this.grant)
      if (revision !== this.revision) {
        return
      }
      // An explicit copy can select the same text after the user copied something on their Mac.
      // Clicks and ambiguous shortcuts must never restore an old remote clipboard over the Mac's.
      if (text === previous && (!explicit || attempt < delays.length - 1)) {
        continue
      }
      this.previous = Promise.resolve(text)
      if (text && (explicit || previous !== undefined)) {
        await this.local.writeClipboard(text)
      }
      return
    }
  }
}
