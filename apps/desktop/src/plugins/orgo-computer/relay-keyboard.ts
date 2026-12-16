import { HID_KEYS, type InputEvent } from './relay-protocol'

const CTRL = 1
const SHIFT = 2
const ALT = 4
const META = 8

// Browser navigation, tab cycling and text editing aren't a simple Command → Control swap.
function macShortcut({ code, altKey, metaKey, shiftKey }: KeyboardEvent): [string, number] | undefined {
  const shift = shiftKey ? SHIFT : 0
  if (!metaKey) {
    if (altKey && ['ArrowLeft', 'ArrowRight', 'Backspace', 'Delete'].includes(code)) {
      return [code, CTRL | shift]
    }
    return
  }
  if (altKey) {
    return {
      ArrowLeft: ['PageUp', CTRL],
      ArrowRight: ['PageDown', CTRL],
      KeyI: ['KeyI', CTRL | SHIFT],
      KeyJ: ['KeyJ', CTRL | SHIFT],
      KeyC: ['KeyC', CTRL | SHIFT],
      KeyU: ['KeyU', CTRL]
    }[code] as [string, number] | undefined
  }
  return {
    ArrowLeft: ['Home', shift],
    ArrowRight: ['End', shift],
    ArrowUp: ['Home', CTRL | shift],
    ArrowDown: ['End', CTRL | shift],
    BracketLeft: shiftKey ? ['PageUp', CTRL] : ['ArrowLeft', ALT],
    BracketRight: shiftKey ? ['PageDown', CTRL] : ['ArrowRight', ALT]
  }[code] as [string, number] | undefined
}

// Keep characters produced by the Mac layout (e.g. Option+2 → ™) instead of an Alt chord
// or the corresponding US key. Ordinary keys still have physical down/up and repeat semantics.
function macCharacter(event: KeyboardEvent) {
  if (event.metaKey || event.ctrlKey || event.type !== 'keydown' || !event.key) {
    return
  }
  const codepoint = event.key.codePointAt(0)!
  if (codepoint > 127 && String.fromCodePoint(codepoint) === event.key) {
    return codepoint
  }
}

export class RelayKeyboard {
  private readonly mac = /Mac|iPhone|iPad/.test(navigator.platform)
  private readonly held = new Set<number>()
  modifiers = 0

  constructor(private readonly send: (event: InputEvent) => void) {}

  get pressed() {
    return Boolean(this.modifiers || this.held.size)
  }

  reset() {
    this.modifiers = 0
    this.held.clear()
  }

  // X11 listens to the actual HID transitions, not just the mask. Reconcile on every chord:
  // Command may already be down when the canvas takes focus, or its release may have been lost.
  private sync(mask: number) {
    for (let i = 0; i < 4; i++) {
      const bit = 1 << i
      if ((mask ^ this.modifiers) & bit) {
        this.modifiers ^= bit
        this.send({ key: HID_KEYS.ControlLeft + i, type: mask & bit ? 'keyDown' : 'keyUp' })
      }
    }
  }

  private mask(event: MouseEvent | KeyboardEvent) {
    return (
      (event.ctrlKey ? CTRL : 0) |
      (event.shiftKey ? SHIFT : 0) |
      (event.altKey ? ALT : 0) |
      (event.metaKey ? (this.mac ? CTRL : META) : 0)
    )
  }

  private tap(code: string, mask: number) {
    const key = HID_KEYS[code]
    const previous = this.modifiers
    this.sync(mask)
    this.send({ key, type: 'keyDown' })
    this.send({ key, type: 'keyUp' })
    this.sync(previous)
  }

  copy(cut: boolean) {
    this.tap(cut ? 'KeyX' : 'KeyC', CTRL)
  }

  paste(shift: boolean) {
    this.tap('KeyV', CTRL | (shift ? SHIFT : 0))
  }

  handle(event: KeyboardEvent) {
    const character = this.mac && macCharacter(event)
    if (character) {
      this.sync(0)
      this.send({ codepoint: character, type: 'text' })
      return
    }
    const key = HID_KEYS[event.code]
    const chord = this.mac && event.type === 'keydown' && (event.metaKey || event.altKey) && macShortcut(event)
    if (chord) {
      this.tap(...chord)
      return
    }
    this.sync(this.mask(event))
    if (key === undefined || key >= HID_KEYS.ControlLeft) {
      return
    }
    if (event.type === 'keyup') {
      if (this.held.delete(key)) {
        this.send({ key, type: 'keyUp' })
      }
      return
    }

    this.send({ key, type: 'keyDown' })
    // macOS omits keyup for a key released while Command is down.
    if (this.mac && event.metaKey) {
      this.send({ key, type: 'keyUp' })
    } else {
      this.held.add(key)
    }
  }
}
