import chalk from 'chalk'
import { marked, type Token, type Tokens } from 'marked'
import stripAnsi from 'strip-ansi'
import { color } from '../../components/design-system/color.js'
import { BLOCKQUOTE_BAR } from '../../constants/figures.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { wrapAnsi } from '../../ink/wrapAnsi.js'
import { supportsHyperlinks } from '../../ink/supports-hyperlinks.js'
import type { CliHighlight } from './cliHighlight.js'
import { logForDebugging } from '../telemetry/debug.js'
import { createHyperlink } from './hyperlink.js'
import { stripPromptXMLTags } from '../messages.js'
import type { ThemeName } from './theme.js'

// Use \n unconditionally — os.EOL is \r\n on Windows, and the extra \r
// breaks the character-to-segment mapping in applyStylesToWrappedText,
// causing styled text to shift right.
const EOL = '\n'

let markedConfigured = false

export function configureMarked(): void {
  if (markedConfigured) return
  markedConfigured = true

  // Disable strikethrough parsing - the model often uses ~ for "approximate"
  // (e.g., ~100) and rarely intends actual strikethrough formatting
  marked.use({
    tokenizer: {
      del() {
        return undefined
      },
    },
  })
}

export function applyMarkdown(
  content: string,
  theme: ThemeName,
  highlight: CliHighlight | null = null,
  textWidth?: number,
): string {
  configureMarked()
  return marked
    .lexer(stripPromptXMLTags(content))
    .map(_ => formatToken(_, theme, 0, null, null, highlight, textWidth))
    .join('')
    .trim()
}

/**
 * Plain-text rendering for screen-reader mode: token → readable text with
 * no ANSI, no box-drawing, no decorative markers. Tables read as one
 * `Header: value. Header: value.` sentence per row.
 */
export function formatScreenReaderToken(
  token: Token,
  theme: ThemeName,
  highlight: CliHighlight | null = null,
): string {
  if (token.type === 'table') {
    return formatScreenReaderTable(token as Tokens.Table, theme, highlight)
  }
  return stripAnsi(formatToken(token, theme, 0, null, null, highlight)).trim()
}

export function formatScreenReaderTable(
  tableToken: Tokens.Table,
  theme: ThemeName,
  highlight: CliHighlight | null = null,
): string {
  const headerTexts = tableToken.header.map(header =>
    stripAnsi(
      (header.tokens ?? [])
        .map(_ => formatToken(_, theme, 0, null, null, highlight))
        .join(''),
    ).trim(),
  )
  const cellText = (cell: Tokens.TableCell | undefined): string =>
    stripAnsi(
      (cell?.tokens ?? [])
        .map(_ => formatToken(_, theme, 0, null, null, highlight))
        .join(''),
    )
      .replace(/\s+/g, ' ')
      .trim()
  return tableToken.rows
    .map(row =>
      row
        .map((cell, index) => {
          const label = headerTexts[index] ?? `Column ${index + 1}`
          const value = cellText(cell)
          return value ? `${label}: ${value}.` : `${label}: empty.`
        })
        .join(' '),
    )
    .join('\n')
}

export function formatToken(
  token: Token,
  theme: ThemeName,
  listDepth = 0,
  orderedListNumber: number | null = null,
  parent: Token | null = null,
  highlight: CliHighlight | null = null,
  /**
   * Available terminal width (columns) for pre-wrapping list items so
   * wrapped lines get a hanging indent instead of flushing to column 0
   * when Ink wraps. Undefined = no pre-wrap (callers without a width,
   * e.g. table cells which manage their own wrapping).
   */
  textWidth?: number,
): string {
  switch (token.type) {
    case 'blockquote': {
      const inner = (token.tokens ?? [])
        .map(_ => formatToken(_, theme, 0, null, null, highlight))
        .join('')
      // Prefix each line with a dim vertical bar. Keep text italic but at
      // normal brightness — chalk.dim is nearly invisible on dark themes.
      const bar = chalk.dim(BLOCKQUOTE_BAR)
      return inner
        .split(EOL)
        .map(line =>
          stripAnsi(line).trim() ? `${bar} ${chalk.italic(line)}` : line,
        )
        .join(EOL)
    }
    case 'code': {
      // Language-less blocks (usually commands/shell snippets) are colored
      // like inline code so they stand out from prose, instead of the plain
      // plaintext highlight fallback which renders as unstyled text.
      if (!token.lang) {
        return (
          token.text
            .split(EOL)
            .map(line => color('permission', theme)(line))
            .join(EOL) + EOL
        )
      }
      if (!highlight) {
        return token.text + EOL
      }
      let language = 'plaintext'
      if (highlight.supportsLanguage(token.lang)) {
        language = token.lang
      } else {
        logForDebugging(
          `Language not supported while highlighting code, falling back to plaintext: ${token.lang}`,
        )
      }
      // Highlight cost grows superlinearly with single-line length (a 200KB
      // line takes ~14s in typescript, ~60s in bash). A block containing
      // such a line falls back to plaintext instead of freezing the UI;
      // normal multi-line code is unaffected (cost is linear across lines).
      const MAX_HIGHLIGHT_LINE_LENGTH = 4000
      if (
        language !== 'plaintext' &&
        token.text.split(EOL).some(line => line.length > MAX_HIGHLIGHT_LINE_LENGTH)
      ) {
        logForDebugging(
          `Skipping syntax highlighting for code block with very long line(s) (language: ${token.lang})`,
        )
        language = 'plaintext'
      }
      return highlight.highlight(token.text, { language }) + EOL
    }
    case 'codespan': {
      // inline code
      return color('permission', theme)(token.text)
    }
    case 'em':
      return chalk.italic(
        (token.tokens ?? [])
          .map(_ => formatToken(_, theme, 0, null, parent, highlight))
          .join(''),
      )
    case 'strong':
      return chalk.bold(
        (token.tokens ?? [])
          .map(_ => formatToken(_, theme, 0, null, parent, highlight))
          .join(''),
      )
    case 'heading':
      switch (token.depth) {
        case 1: // h1
          return (
            chalk.bold.italic.underline(
              (token.tokens ?? [])
                .map(_ => formatToken(_, theme, 0, null, null, highlight))
                .join(''),
            ) +
            EOL +
            EOL
          )
        case 2: // h2
          return (
            chalk.bold(
              (token.tokens ?? [])
                .map(_ => formatToken(_, theme, 0, null, null, highlight))
                .join(''),
            ) +
            EOL +
            EOL
          )
        default: // h3+
          return (
            chalk.bold(
              (token.tokens ?? [])
                .map(_ => formatToken(_, theme, 0, null, null, highlight))
                .join(''),
            ) +
            EOL +
            EOL
          )
      }
    case 'hr':
      return '---'
    case 'image':
      return token.href
    case 'link': {
      // Prevent mailto links from being displayed as clickable links
      if (token.href.startsWith('mailto:')) {
        // Extract email from mailto: link and display as plain text
        const email = token.href.replace(/^mailto:/, '')
        return email
      }
      // Extract display text from the link's child tokens
      const linkText = (token.tokens ?? [])
        .map(_ => formatToken(_, theme, 0, null, token, highlight))
        .join('')
      const plainLinkText = stripAnsi(linkText)
      // If the link has meaningful display text (different from the URL),
      // show it as a clickable hyperlink. In terminals that support OSC 8,
      // users see the text and can hover/click to see the URL.
      if (plainLinkText && plainLinkText !== token.href) {
        return createHyperlink(token.href, linkText, { theme })
      }
      // When the display text matches the URL (or is empty), just show the URL
      return createHyperlink(token.href, undefined, { theme })
    }
    case 'list': {
      return token.items
        .map((_: Token, index: number) =>
          formatToken(
            _,
            theme,
            listDepth,
            token.ordered ? token.start + index : null,
            token,
            highlight,
            textWidth,
          ),
        )
        .join('')
    }
    case 'list_item': {
      // Marker + hanging indent live here (not in the text case) so loose
      // items — whose content is a `paragraph` child, not `text` — get
      // their bullet/number/checkbox too, and so wrapping can be done
      // against the real terminal width with continuation lines aligned
      // under the item text. Tight items have a `text` child; task items
      // lead with a `checkbox` child (renders '' here; the marker below
      // keys off the item's task/checked state).
      const item = token as Tokens.ListItem
      const marker = listItemMarker(item, listDepth + 1, orderedListNumber)
      const depthIndent = '  '.repeat(listDepth)
      const hangingIndent = depthIndent + ' '.repeat(marker.length)
      const wrapWidth =
        textWidth !== undefined
          ? Math.max(10, textWidth - depthIndent.length - marker.length)
          : undefined
      let markerPlaced = false
      const parts: string[] = []
      for (const child of token.tokens ?? []) {
        if (child.type === 'space') {
          parts.push(EOL)
          continue
        }
        if (child.type === 'checkbox') {
          continue
        }
        const rendered = formatToken(
          child,
          theme,
          listDepth + 1,
          orderedListNumber,
          token,
          highlight,
          textWidth,
        )
        const body = rendered.replace(/\n+$/, '')
        if (!body.trim()) {
          continue
        }
        const isTextBlock = child.type === 'text' || child.type === 'paragraph'
        // Wrap prose to the available width; code/quote lines are only
        // indented (wrapping code would corrupt it). Softbreaks become
        // spaces so the wrap flows like terminal wrapping.
        const flowed =
          isTextBlock && wrapWidth !== undefined
            ? wrapAnsi(body.replace(/\n/g, ' '), wrapWidth, {
                hard: false,
                trim: false,
                wordWrap: true,
              })
                // trim:false keeps the space at each wrap point as a
                // leading space on the next line; drop it (the hanging
                // indent we add below provides the separation).
                .split(EOL)
                .map((l, i) => (i === 0 ? l : l.replace(/^ +/, '')))
                .join(EOL)
            : body
        const lines = flowed.split(EOL)
        const placed = lines
          .map((line, i) => {
            if (!line.trim()) return line
            if (i === 0 && !markerPlaced) {
              markerPlaced = true
              return `${depthIndent}${marker}${line}`
            }
            return `${hangingIndent}${line}`
          })
          .join(EOL)
        parts.push(placed + EOL)
      }
      return parts.join('')
    }
    case 'paragraph':
      return (
        (token.tokens ?? [])
          .map(_ => formatToken(_, theme, 0, null, null, highlight))
          .join('') + EOL
      )
    case 'space':
      return EOL
    case 'br':
      return EOL
    case 'checkbox':
      // Rendered by the following text token (see the list_item branch
      // below), which keys off the parent item's task/checked state. The
      // checkbox token itself contributes no output here.
      return ''
    case 'text':
      if (parent?.type === 'link') {
        // Already inside a markdown link — the link handler will wrap this
        // in an OSC 8 hyperlink. Linkifying here would nest a second OSC 8
        // sequence, and terminals honor the innermost one, overriding the
        // link's actual href.
        return decodeNbsp(token.text)
      }
      if (parent?.type === 'list_item') {
        // Body only — the list_item case adds the marker, hanging indent,
        // terminal-width wrapping, and trailing newline (it also covers
        // loose items whose content is a paragraph, not a text token).
        return token.tokens
          ? token.tokens
              .map(_ =>
                formatToken(_, theme, listDepth, orderedListNumber, token, highlight),
              )
              .join('')
          : linkifyIssueReferences(token.text)
      }
      return linkifyIssueReferences(token.text)
    case 'table': {
      const tableToken = token as Tokens.Table
      // Same 200-row cap as the grid renderer, so copied/transcribed output
      // stays bounded too.
      const MAX_TABLE_ROWS = 200
      const allRows = tableToken.rows
      const visibleRows = allRows.slice(0, MAX_TABLE_ROWS)
      const hiddenRows = Math.max(0, allRows.length - visibleRows.length)

      // Helper function to get the text content that will be displayed (after stripAnsi)
      function getDisplayText(tokens: Token[] | undefined): string {
        return stripAnsi(
          tokens
            ?.map(_ => formatToken(_, theme, 0, null, null, highlight))
            .join('') ?? '',
        )
      }

      // Determine column widths based on displayed content (without formatting)
      const columnWidths = tableToken.header.map((header, index) => {
        let maxWidth = stringWidth(getDisplayText(header.tokens))
        for (const row of visibleRows) {
          const cellLength = stringWidth(getDisplayText(row[index]?.tokens))
          maxWidth = Math.max(maxWidth, cellLength)
        }
        return Math.max(maxWidth, 3) // Minimum width of 3
      })

      // Format header row
      let tableOutput = '| '
      tableToken.header.forEach((header, index) => {
        const content =
          header.tokens
            ?.map(_ => formatToken(_, theme, 0, null, null, highlight))
            .join('') ?? ''
        const displayText = getDisplayText(header.tokens)
        const width = columnWidths[index]!
        const align = tableToken.align?.[index]
        tableOutput +=
          padAligned(content, stringWidth(displayText), width, align) + ' | '
      })
      tableOutput = tableOutput.trimEnd() + EOL

      // Add separator row
      tableOutput += '|'
      columnWidths.forEach(width => {
        // Always use dashes, don't show alignment colons in the output
        const separator = '-'.repeat(width + 2) // +2 for spaces on each side
        tableOutput += separator + '|'
      })
      tableOutput += EOL

      // Format data rows
      visibleRows.forEach(row => {
        tableOutput += '| '
        row.forEach((cell, index) => {
          const content =
            cell.tokens
              ?.map(_ => formatToken(_, theme, 0, null, null, highlight))
              .join('') ?? ''
          const displayText = getDisplayText(cell.tokens)
          const width = columnWidths[index]!
          const align = tableToken.align?.[index]
          tableOutput +=
            padAligned(content, stringWidth(displayText), width, align) + ' | '
        })
        tableOutput = tableOutput.trimEnd() + EOL
      })

      if (hiddenRows > 0) {
        // Header line width is Σw + 3n + 1; notice overhead is 4 (`| ` … ` |`).
        const innerWidth = columnWidths.reduce((sum, w) => sum + w + 3, 0)
        const noticeText = `… ${hiddenRows} more rows`
        const pad = Math.max(0, innerWidth - 3 - stringWidth(noticeText))
        tableOutput += `| ${noticeText}${' '.repeat(pad)} |` + EOL
      }

      return tableOutput + EOL
    }
    case 'escape':
      // Markdown escape: \) → ), \\ → \, etc.
      return token.text
    case 'def':
    case 'del':
    case 'html':
      // These token types are not rendered
      return ''
  }
  return ''
}

// Matches owner/repo#NNN style GitHub issue/PR references. The qualified form
// is unambiguous — bare #NNN was removed because it guessed the current repo
// and was wrong whenever the assistant discussed a different one.
// Owner segment disallows dots (GitHub usernames are alphanumerics + hyphens
// only) so hostnames like docs.github.io/guide#42 don't false-positive. Repo
// segment allows dots (e.g. cc.kurs.web). Lookbehind is avoided — it defeats
// YARR JIT in JSC.
const ISSUE_REF_PATTERN =
  /(^|[^\w./-])([A-Za-z0-9][\w-]*\/[A-Za-z0-9][\w.-]*)#(\d+)\b/g

/**
 * Models use `&nbsp;` to indent (e.g. table row labels); in the terminal
 * that must render as a plain space, not literal entity text.
 */
function decodeNbsp(text: string): string {
  return text.includes('&')
    ? text.replace(/&nbsp;|&#0*160;|&#x0*a0;/gi, ' ')
    : text
}

/**
 * Marker prefix for a list item's text: `- `/`N. ` for normal items, or the
 * GFM task checkbox (`☐ `/`☑ `) for task items. Task rendering keys off the
 * parent item rather than the `checkbox` token so items whose content
 * starts with a heading/quote/list/code still get their checkbox.
 */
function listItemMarker(
  parent: Token,
  listDepth: number,
  orderedListNumber: number | null,
): string {
  const item = parent as Tokens.ListItem
  if (item.task) {
    return item.checked ? '☑ ' : '☐ '
  }
  return `${orderedListNumber === null ? '-' : getListNumber(listDepth, orderedListNumber) + '.'} `
}

/**
 * Replaces owner/repo#123 references with clickable hyperlinks to GitHub.
 */
function linkifyIssueReferences(text: string): string {
  const decoded = decodeNbsp(text)
  if (!supportsHyperlinks()) {
    return decoded
  }
  text = decoded
  return text.replace(
    ISSUE_REF_PATTERN,
    (_match, prefix, repo, num) =>
      prefix +
      createHyperlink(
        `https://github.com/${repo}/issues/${num}`,
        `${repo}#${num}`,
      ),
  )
}

function numberToLetter(n: number): string {
  let result = ''
  while (n > 0) {
    n--
    result = String.fromCharCode(97 + (n % 26)) + result
    n = Math.floor(n / 26)
  }
  return result
}

const ROMAN_VALUES: ReadonlyArray<[number, string]> = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
]

function numberToRoman(n: number): string {
  let result = ''
  for (const [value, numeral] of ROMAN_VALUES) {
    while (n >= value) {
      result += numeral
      n -= value
    }
  }
  return result
}

function getListNumber(listDepth: number, orderedListNumber: number): string {
  switch (listDepth) {
    case 0:
    case 1:
      return orderedListNumber.toString()
    case 2:
      return numberToLetter(orderedListNumber)
    case 3:
      return numberToRoman(orderedListNumber)
    default:
      return orderedListNumber.toString()
  }
}

/**
 * Pad `content` to `targetWidth` according to alignment. `displayWidth` is the
 * visible width of `content` (caller computes this, e.g. via stringWidth on
 * stripAnsi'd text, so ANSI codes in `content` don't affect padding).
 */
export function padAligned(
  content: string,
  displayWidth: number,
  targetWidth: number,
  align: 'left' | 'center' | 'right' | null | undefined,
): string {
  const padding = Math.max(0, targetWidth - displayWidth)
  if (align === 'center') {
    const leftPad = Math.floor(padding / 2)
    return ' '.repeat(leftPad) + content + ' '.repeat(padding - leftPad)
  }
  if (align === 'right') {
    return ' '.repeat(padding) + content
  }
  return content + ' '.repeat(padding)
}
