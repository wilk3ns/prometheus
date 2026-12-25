/** The little HCL the offline tests need: comments removed, blocks found by their header, quoted strings listed. Not a parser: `tofu validate` is. */

/** Text without comments. A `#` or `//` inside a string stays (an address contains `//`). */
export function withoutComments(text) {
  return text
    .split('\n')
    .map((line) => {
      let quoted = false;
      for (let i = 0; i < line.length; i += 1) {
        if (line[i] === '"' && line[i - 1] !== '\\') quoted = !quoted;
        else if (!quoted && (line[i] === '#' || line.startsWith('//', i))) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

/** The bodies of every block or object whose header matches, e.g. `/resource "x" "y" /`. The header must end just before the opening brace. */
export function blocks(text, header) {
  const found = [];
  const re = new RegExp(`${header.source}\\s*\\{`, 'gm');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    let depth = 1;
    let end = re.lastIndex;
    for (; end < text.length && depth > 0; end += 1) {
      if (text[end] === '{') depth += 1;
      else if (text[end] === '}') depth -= 1;
    }
    found.push({ header: m[0], body: text.slice(re.lastIndex, end - 1) });
  }
  return found;
}

/** The value text of `name = value` on one line of a block body, or undefined. */
export function argument(body, name) {
  return new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(body)?.[1];
}

export const strings = (text) => [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
