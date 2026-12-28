/**
 * Whether `text` matches a pattern of the filter operator Like: `%` stands for any text, `_` for any
 * character, `[abc]` and `[a-c]` for one of the characters, `[^abc]` for any other one, and `\` makes the
 * next character a normal one.
 *
 * It does not use a RegExp, whose run time a client could make grow exponentially with its pattern.
 *
 * @see OPC UA Part 4 §7.7.3, Table 120
 */
export function matchesLikePattern(text: string, pattern: string): boolean {
  const parts = parsePattern(pattern)
  const characters = Array.from(text)
  let [position, part] = [0, 0]
  // Where to go on if the text after the last `%` does not match: it has to stand for one more character.
  let [retryPosition, retryPart] = [0, -1]
  while (position < characters.length) {
    const current = parts.at(part)
    if (part < parts.length && current === ANY_TEXT) {
      retryPart = ++part
      retryPosition = position
    } else if (part < parts.length && typeof current === 'function' && current(characters[position])) {
      position++
      part++
    } else if (retryPart >= 0) {
      position = ++retryPosition
      part = retryPart
    } else {
      return false
    }
  }
  return parts.slice(part).every(remaining => remaining === ANY_TEXT)
}

const ANY_TEXT = '%'
type PatternPart = typeof ANY_TEXT | ((character: string) => boolean)

function parsePattern(pattern: string): PatternPart[] {
  const characters = Array.from(pattern)
  const parts: PatternPart[] = []
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index]
    const listEnd = character === '[' ? characters.indexOf(']', index + 1) : -1
    if (character === '%') {
      parts.push(ANY_TEXT)
    } else if (character === '_') {
      parts.push(() => true)
    } else if (listEnd > index) {
      parts.push(parseList(characters.slice(index + 1, listEnd)))
      index = listEnd
    } else {
      const isEscape = character === '\\' && index + 1 < characters.length
      const literal = isEscape ? characters[++index] : character
      parts.push(other => other === literal)
    }
  }
  return parts
}

function parseList(content: readonly string[]): (character: string) => boolean {
  const isExcluded = content[0] === '^'
  const list = isExcluded ? content.slice(1) : content
  const ranges: [string, string][] = []
  for (let index = 0; index < list.length; index++) {
    if (list[index + 1] === '-' && index + 2 < list.length) {
      ranges.push([list[index], list[index + 2]])
      index += 2
    } else {
      ranges.push([list[index], list[index]])
    }
  }
  return character => ranges.some(([first, last]) => character >= first && character <= last) !== isExcluded
}
