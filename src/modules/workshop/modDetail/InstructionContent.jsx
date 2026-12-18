import { Fragment, useMemo } from 'react'
import { MarkdownContent, RichTextContent } from '../../../components/common/RichTextEditor'
import { splitBilibiliEmbeds } from '../../../utils/bilibiliEmbed'
import { BilibiliEmbed } from './BilibiliEmbed'

/**
 * 详细说明正文：按出现位置把 B 站视频替换成播放器，其余内容仍走原来的
 * Markdown / 富文本渲染，保证复制、灯箱、链接卡片等既有行为不变。
 */
export function InstructionContent({ format, instructions, onImageClick }) {
  const isRichText = format === 'richtext'
  const segments = useMemo(
    // 富文本里裸链接可能落在标签属性中，只处理嵌入代码与 <a> 链接
    () => splitBilibiliEmbeds(instructions, { allowBareUrls: !isRichText }),
    [instructions, isRichText],
  )

  if (segments.length === 0) return null

  return segments.map((seg, i) => (
    seg.type === 'video'
      ? <BilibiliEmbed key={`video-${i}`} video={seg.video} />
      : (
        <Fragment key={`text-${i}`}>
          {isRichText
            ? <RichTextContent html={seg.text} onImageClick={onImageClick} variant="article" />
            : <MarkdownContent markdown={seg.text} onImageClick={onImageClick} variant="article" />}
        </Fragment>
      )
  ))
}

export default InstructionContent