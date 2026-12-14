/** Keep channel-bound support replies readable on transports that render plain text. */
export function supportPlainText(text: string) {
  return text.replace(/^ {0,3}(?:`{3,}|~{3,})[a-z0-9_-]*[ \t]*$/gim, '')
    .replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, '$1 ($2)')
    .trim()
}
