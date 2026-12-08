import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './markdown'

describe('renderMarkdown 换行', () => {
  it('单个换行渲染成 <br>，与输入框里的回车一致', () => {
    expect(renderMarkdown('第一行\n第二行')).toBe('<p>第一行<br>第二行</p>\n')
  })

  it('空一行（两下回车）分成两个段落', () => {
    expect(renderMarkdown('第一行\n\n第二行')).toBe('<p>第一行</p>\n<p>第二行</p>\n')
  })

  it('多余空行按 Markdown 规范折叠，不产生空段落', () => {
    expect(renderMarkdown('第一行\n\n\n\n第二行')).toBe('<p>第一行</p>\n<p>第二行</p>\n')
  })

  it('行首行内标签不开启 HTML block，后续图片语法仍被解析', () => {
    const html = renderMarkdown('文字\n</br>\n![图](x.png)')
    expect(html).toContain('<img src="x.png" alt="图">')
    expect(html).not.toContain('![图]')
  })
})
