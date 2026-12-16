/** Deterministic normal flow, including virtual gaps, in jsdom. */
export function stubPagedThreadLayout(clientHeight: number) {
  // Count spacer height in the scroll range, not as mounted turns.
  const GROUP_H = 400
  const scrollHeightNow = () =>
    Array.from(
      window.document.querySelectorAll<HTMLElement>('[data-slot="aui_message-group"], [data-slot="aui_turn-spacer"]')
    ).reduce((height, node) => height + (Number.parseFloat(node.style.height) || GROUP_H), 0)

  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => GROUP_H
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: scrollHeightNow
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => clientHeight
  })

  return scrollHeightNow
}
