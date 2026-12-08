/** 讨论区投票类型 → i18n key；三处展示（卡片/详情/我的帖子）共用一份。 */
export const POLL_TYPE_LABELS = {
  single: 'discussion.pollSingle',
  multiple: 'discussion.pollMultiple',
  number: 'discussion.pollNumber',
}

/** 未知类型回落单选文案，避免界面出现空标签。 */
export function pollTypeLabelKey(type) {
  return POLL_TYPE_LABELS[type] || 'discussion.pollSingle'
}
