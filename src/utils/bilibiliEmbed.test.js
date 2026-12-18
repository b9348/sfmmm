import { describe, expect, it } from 'vitest'
import { parseBilibiliVideo, splitBilibiliEmbeds } from './bilibiliEmbed'

const BV = 'BV1xx411c7mD'

describe('parseBilibiliVideo', () => {
  it('视频直链：取 bvid / 分 P / 起播秒数', () => {
    const video = parseBilibiliVideo(`https://www.bilibili.com/video/${BV}/?p=2&t=90&spm_id_from=333`)
    expect(video).toMatchObject({ bvid: BV, aid: '', page: 2, start: 90 })
    expect(video.src).toContain(`bvid=${BV}`)
    expect(video.src).toContain('page=2')
    expect(video.src).toContain('t=90')
    expect(video.src.startsWith('https://player.bilibili.com/player.html?')).toBe(true)
  })

  it('av 号与 aid 参数都认；player.html 可带 aid', () => {
    expect(parseBilibiliVideo('https://www.bilibili.com/video/av170001')).toMatchObject({ bvid: '', aid: '170001' })
    expect(parseBilibiliVideo('https://player.bilibili.com/player.html?aid=170001&cid=1&page=3')).toMatchObject({
      aid: '170001',
      page: 3,
    })
  })

  it('起播时间支持 1m30s 写法', () => {
    expect(parseBilibiliVideo(`https://www.bilibili.com/video/${BV}?t=1m30s`).start).toBe(90)
    expect(parseBilibiliVideo(`https://www.bilibili.com/video/${BV}?t=90s`).start).toBe(90)
  })

  it('协议相对链接补齐 https，缺省参数不写进 src', () => {
    const video = parseBilibiliVideo(`//player.bilibili.com/player.html?bvid=${BV}`)
    expect(video.page).toBe(1)
    expect(video.start).toBe(0)
    expect(video.src).not.toContain('t=')
  })

  it('非 B 站域名、无视频号的页面、短链都不嵌入', () => {
    expect(parseBilibiliVideo(`https://example.com/video/${BV}`)).toBeNull()
    expect(parseBilibiliVideo('https://www.bilibili.com/video/')).toBeNull()
    expect(parseBilibiliVideo('https://space.bilibili.com/123')).toBeNull()
    expect(parseBilibiliVideo('https://b23.tv/abcdEF')).toBeNull()
    expect(parseBilibiliVideo('')).toBeNull()
    expect(parseBilibiliVideo('不是链接')).toBeNull()
  })
})

describe('splitBilibiliEmbeds', () => {
  it('嵌入代码整段替换为播放器，前后文本保留', () => {
    const raw = [
      '安装前先看视频：',
      '',
      `<iframe src="//player.bilibili.com/player.html?bvid=${BV}&page=1" scrolling="no" border="0" frameborder="no" framespacing="0" allowfullscreen="true"> </iframe>`,
      '',
      '然后解压到插件目录。',
    ].join('\n')
    const segments = splitBilibiliEmbeds(raw)
    expect(segments.map((s) => s.type)).toEqual(['text', 'video', 'text'])
    expect(segments[1].video.bvid).toBe(BV)
    expect(segments[0].text).toContain('安装前先看视频')
    expect(segments[2].text).toContain('解压到插件目录')
    expect(segments.some((s) => s.type === 'text' && s.text.includes('<iframe'))).toBe(false)
  })

  it('Markdown 链接：链接文字成为标题，不留空链接', () => {
    const segments = splitBilibiliEmbeds(`前\n\n[攻略视频](https://www.bilibili.com/video/${BV}?p=2)\n\n后`)
    const video = segments.find((s) => s.type === 'video')
    expect(video.video.title).toBe('攻略视频')
    expect(video.video.page).toBe(2)
    expect(segments.some((s) => s.type === 'text' && s.text.includes('[攻略视频]'))).toBe(false)
  })

  it('裸链接就地替换，句末标点留在文本里', () => {
    const segments = splitBilibiliEmbeds(`看这个 https://www.bilibili.com/video/${BV}。然后继续`)
    expect(segments.map((s) => s.type)).toEqual(['text', 'video', 'text'])
    expect(segments[2].text.trim()).toBe('。然后继续')
  })

  it('富文本只处理 <a> 与嵌入代码，不动裸链接文本', () => {
    const html = `<p>看 <a href="https://www.bilibili.com/video/${BV}">演示</a></p><p>https://www.bilibili.com/video/${BV}</p>`
    const segments = splitBilibiliEmbeds(html, { allowBareUrls: false })
    const videos = segments.filter((s) => s.type === 'video')
    expect(videos).toHaveLength(1)
    expect(videos[0].video.title).toBe('演示')
    expect(segments.some((s) => s.type === 'text' && s.text.includes('https://www.bilibili.com'))).toBe(true)
  })

  it('非 B 站链接与非 B 站 iframe 原样保留', () => {
    const raw = '<iframe src="https://example.com/player"></iframe>\n\n[B站主页](https://space.bilibili.com/123)'
    const segments = splitBilibiliEmbeds(raw)
    expect(segments.some((s) => s.type === 'video')).toBe(false)
    expect(segments[0].text).toContain('example.com/player')
    expect(segments[0].text).toContain('[B站主页]')
  })

  it('自动链接与图片语法不留下孤立字符', () => {
    const auto = splitBilibiliEmbeds(`看 <https://www.bilibili.com/video/${BV}> 这个`)
    expect(auto.map((s) => s.type)).toEqual(['text', 'video', 'text'])
    expect(auto[0].text).not.toContain('<')
    expect(auto[2].text).not.toContain('>')

    const image = splitBilibiliEmbeds(`![封面](https://www.bilibili.com/video/${BV})`)
    expect(image.some((s) => s.type === 'video')).toBe(false)
    expect(image[0].text).toContain('![封面]')
  })

  it('没有视频时只有一段文本；空输入返回空数组', () => {
    expect(splitBilibiliEmbeds('普通说明')).toEqual([{ type: 'text', text: '普通说明' }])
    expect(splitBilibiliEmbeds('')).toEqual([])
    expect(splitBilibiliEmbeds(null)).toEqual([])
  })

  it('同一视频出现多次则各自就地嵌入', () => {
    const segments = splitBilibiliEmbeds(`https://www.bilibili.com/video/${BV}\n\n分隔\n\nhttps://www.bilibili.com/video/${BV}`)
    expect(segments.filter((s) => s.type === 'video')).toHaveLength(2)
  })
})