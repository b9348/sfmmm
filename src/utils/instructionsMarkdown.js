/**
 * 详情页「复制 / 保存为 Markdown」的导出文本拼装。
 *
 * 详细说明按语言存两种格式：Markdown 原文或富文本 HTML（Tiptap 产出）。
 * 导出目标是 .md，富文本要先转成 Markdown；这里只覆盖编辑器会用到的标签
 * （段落、标题、列表、引用、代码块、行内样式、链接、图片），未知标签按
 * 内容透传，保证导出正文可读、可继续编辑。
 */

const ELEMENT_NODE = 1
const TEXT_NODE = 3

const INLINE_TAGS = new Set([
  'a', 'b', 'strong', 'i', 'em', 's', 'strike', 'del', 'u', 'mark',
  'code', 'span', 'img', 'br', 'sub', 'sup',
])

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function textValue(node) {
  return (node.nodeValue || '').replace(/\u00a0/g, ' ')
}

function inlineOf(node) {
  let out = ''
  for (const child of Array.from(node.childNodes)) out += inline(child)
  return out
}

function inline(node) {
  if (node.nodeType === TEXT_NODE) return textValue(node)
  if (node.nodeType !== ELEMENT_NODE) return ''

  const tag = node.tagName.toLowerCase()
  const inner = inlineOf(node)
  switch (tag) {
    case 'br':
      // 两个空格 + 换行是 Markdown 的硬换行，复制出去后仍保留行内换行
      return '  \n'
    case 'strong':
    case 'b':
      return inner.trim() ? `**${inner}**` : inner
    case 'em':
    case 'i':
      return inner.trim() ? `*${inner}*` : inner
    case 's':
    case 'strike':
    case 'del':
      return inner.trim() ? `~~${inner}~~` : inner
    case 'u':
      // Markdown 没有下划线，退化为 HTML 行内标签（CommonMark 允许行内 HTML）
      return inner.trim() ? `<u>${inner}</u>` : inner
    case 'mark':
      return inner.trim() ? `<mark>${inner}</mark>` : inner
    case 'sub':
      return inner.trim() ? `<sub>${inner}</sub>` : inner
    case 'sup':
      return inner.trim() ? `<sup>${inner}</sup>` : inner
    case 'code': {
      const code = (node.textContent || '').replace(/\u00a0/g, ' ')
      if (!code) return ''
      // 内容自带的单反引号会提前结束行内代码，用双反引号并留空格包起来
      return code.includes('`') ? `\`\` ${code} \`\`` : `\`${code}\``
    }
    case 'a': {
      const href = node.getAttribute('href') || ''
      if (!href) return inner
      const label = inner.trim() || href
      return `[${label}](${href})`
    }
    case 'img': {
      const src = node.getAttribute('src') || ''
      if (!src) return ''
      return `![${node.getAttribute('alt') || ''}](${src})`
    }
    default:
      return inner
  }
}

function codeBlockToMarkdown(node) {
  const codeEl = node.querySelector('code')
  const code = (codeEl ? codeEl.textContent : node.textContent || '').replace(/\u00a0/g, ' ')
  const lang = (codeEl?.getAttribute('class') || '').match(/language-([\w-]+)/)?.[1] || ''
  // 代码正文里可能出现连续反引号，围栏要比其中最长的连续反引号再长一位，
  // 否则代码块会提前结束（围栏至少三个反引号）
  let fenceLength = 3
  for (const run of code.match(/`{3,}/g) || []) fenceLength = Math.max(fenceLength, run.length + 1)
  const fence = '`'.repeat(fenceLength)
  return `${fence}${lang}\n${code.replace(/\n$/, '')}\n${fence}\n\n`
}

// 列表项的混合内容：行内文本 + 嵌套列表/段落。块级元素之间补空行，
// 但嵌套列表紧跟父项文本时只换行，避免出现「- 文本」与子列表之间的大空隙。
function listItemContent(li, depth) {
  let out = ''
  const appendBlock = (markdown, separator) => {
    const trimmed = markdown.trim()
    if (!trimmed) return
    out = out.trimEnd() ? `${out.trimEnd()}${separator}${trimmed}` : trimmed
  }
  for (const child of Array.from(li.childNodes)) {
    if (child.nodeType === TEXT_NODE) {
      const text = textValue(child)
      if (text.trim()) out += text
      continue
    }
    if (child.nodeType !== ELEMENT_NODE) continue
    const tag = child.tagName.toLowerCase()
    if (tag === 'ul' || tag === 'ol') {
      appendBlock(listToMarkdown(child, depth + 1).trimEnd(), '\n')
    } else if (INLINE_TAGS.has(tag)) {
      out += inline(child)
    } else {
      appendBlock(block(child, depth + 1), '\n\n')
    }
  }
  return out
}

function listToMarkdown(node, depth) {
  const ordered = node.tagName.toLowerCase() === 'ol'
  const indent = '  '.repeat(depth)
  const nestedIndent = `${indent}  `
  let index = Number(node.getAttribute('start')) || 1
  const lines = []

  for (const child of Array.from(node.children)) {
    if (child.tagName.toLowerCase() !== 'li') {
      const extra = block(child, depth).trim()
      if (extra) lines.push(indent + extra)
      continue
    }
    const marker = ordered ? `${index++}. ` : '- '
    const content = listItemContent(child, depth).trim()
    if (!content) {
      lines.push((indent + marker).trimEnd())
      continue
    }
    const contentLines = content.split('\n')
    if (contentLines[0].startsWith(nestedIndent)) {
      // 列表项只有子列表：标记单独占一行，子列表保持已有缩进
      lines.push((indent + marker).trimEnd())
      for (const line of contentLines) lines.push(line)
      continue
    }
    lines.push(indent + marker + contentLines[0].trimStart())
    for (let i = 1; i < contentLines.length; i++) {
      const line = contentLines[i]
      if (!line.trim()) {
        lines.push('')
      } else {
        lines.push(line.startsWith(nestedIndent) ? line : nestedIndent + line)
      }
    }
  }

  return `${lines.join('\n')}\n\n`
}

function blockChildren(node, depth) {
  let out = ''
  for (const child of Array.from(node.childNodes)) out += block(child, depth)
  return out
}

function block(node, depth = 0) {
  if (node.nodeType === TEXT_NODE) {
    const text = textValue(node)
    // 容器里排版用的缩进空白忽略，段落内文本之间的空格必须保留
    return text.trim() ? text : ''
  }
  if (node.nodeType !== ELEMENT_NODE) return ''

  const tag = node.tagName.toLowerCase()
  if (INLINE_TAGS.has(tag)) return inline(node)
  if (HEADING_TAGS.has(tag)) {
    const inner = inlineOf(node).trim()
    return inner ? `${'#'.repeat(Number(tag[1]))} ${inner}\n\n` : ''
  }
  switch (tag) {
    case 'p': {
      const inner = inlineOf(node).trim()
      return inner ? `${inner}\n\n` : ''
    }
    case 'ul':
    case 'ol':
      return listToMarkdown(node, depth)
    case 'blockquote': {
      const inner = blockChildren(node, depth).trim()
      if (!inner) return ''
      return `${inner.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n')}\n\n`
    }
    case 'pre':
      return codeBlockToMarkdown(node)
    case 'hr':
      return '---\n\n'
    default: {
      const inner = blockChildren(node, depth).trim()
      return inner ? `${inner}\n\n` : ''
    }
  }
}

function normalizeMarkdown(markdown) {
  // 只折叠正文里连续的空行；代码块内的空行属于代码内容，原样保留。
  // 行尾两个空格承载硬换行，同样不能动。
  const lines = markdown.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let fence = ''
  for (const line of lines) {
    if (!fence) {
      const opening = line.match(/^(`{3,}|~{3,})/)
      if (opening) {
        fence = opening[1]
      } else if (line === '' && out[out.length - 1] === '') {
        continue
      }
      out.push(line)
      continue
    }
    out.push(line)
    if (line.trim() === fence) fence = ''
  }
  return out.join('\n').trim()
}

/** 富文本（Tiptap HTML）转 Markdown。 */
export function htmlToMarkdown(html) {
  if (!html) return ''
  const doc = new DOMParser().parseFromString(String(html), 'text/html')
  return normalizeMarkdown(blockChildren(doc.body, 0))
}

/**
 * 把当前展示的语言详细说明拼成一份 Markdown。
 * 多个语言同时展示时，每段前加语言标题区分；只有一个语言时原样输出。
 *
 * @param {Array<{label?: string, format?: string, instructions?: string}>} entries
 */
export function buildInstructionsMarkdown(entries) {
  const docs = []
  for (const entry of entries || []) {
    if (!entry?.instructions) continue
    const markdown = (entry.format === 'richtext'
      ? htmlToMarkdown(entry.instructions)
      : String(entry.instructions)).trim()
    if (!markdown) continue
    docs.push({ label: entry.label || '', markdown })
  }
  if (docs.length === 0) return ''
  if (docs.length === 1) return docs[0].markdown
  return docs
    .map(({ label, markdown }) => (label ? `## ${label}\n\n${markdown}` : markdown))
    .join('\n\n')
}

/** 导出文件名：去掉 Windows 不允许的字符，语言后缀可选。 */
export function safeMarkdownFileName(base, langCode) {
  // 控制字符不能写进正则（eslint no-control-regex），按码点替换成下划线
  const noControl = Array.from(String(base || 'mod'), ch => (ch.charCodeAt(0) < 32 ? '_' : ch)).join('')
  const cleaned = noControl
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '') || 'mod'
  const suffix = langCode ? `-${String(langCode).replace(/[^a-zA-Z0-9_-]/g, '')}` : ''
  return `${cleaned}${suffix}.md`
}
