/** Python (and SQLite `length`/`substr`) count text in code points; JS strings count UTF-16 units.
 *  Ports of Python string logic use these so an astral character (an emoji) cuts in the same place. */

export function codePointLength(text: string): number {
  let count = 0

  for (const _ of text) {
    count++
  }

  return count
}

export function sliceCodePoints(text: string, count: number): string {
  let units = 0

  for (let points = 0; points < count && units < text.length; points++) {
    units += (text.codePointAt(units) ?? 0) > 0xffff ? 2 : 1
  }

  return text.slice(0, units)
}
