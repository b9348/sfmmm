import { makeStyles, mergeClasses } from '@fluentui/react-components'

/**
 * 垂直折叠动画壳。
 *
 * 数值与 WinNavigationView.css 里的侧栏分组完全一致：
 *   .winnv-group-children { grid-template-rows: 0fr; transition: 200ms cubic-bezier(0,0,0,1) }
 *   .winnv-group.is-expanded > .winnv-group-children { grid-template-rows: 1fr }
 * 用 1fr ↔ 0fr 让内容自己决定高度，不需要 JS 测量；内层 min-height: 0 是 0fr 能真正收到 0 的关键。
 */
const useStyles = makeStyles({
  root: {
    display: 'grid',
    overflow: 'hidden',
    transitionProperty: 'grid-template-rows',
    transitionDuration: '200ms',
    transitionTimingFunction: 'cubic-bezier(0, 0, 0, 1)',
  },
  inner: {
    minHeight: 0,
    overflow: 'hidden',
    // 隔离大段 Markdown 的布局/绘制：展开收起时只重排折叠体内部，
    // 不让内容的重排范围扩散到整页
    contain: 'layout paint',
  },
})

export function CollapseRegion({ id, open, animate = true, className, children }) {
  const styles = useStyles()
  return (
    <div
      id={id}
      className={mergeClasses(styles.root, className)}
      // 行高直接走内联样式，避免 Griffel 原子类的声明顺序影响 0fr/1fr 覆盖；
      // 首次 hydration 时禁用过渡，避免打开详情页自动播放一次展开/收起
      style={{
        gridTemplateRows: open ? '1fr' : '0fr',
        ...(animate ? {} : { transition: 'none' }),
      }}
      aria-hidden={!open}
    >
      {/* 收起时用 inert 阻止 Tab 进入正文里的链接/图片；aria-hidden 只负责读屏。
          React 19 必须传布尔值，inert="" 会被当成 false。 */}
      <div className={styles.inner} inert={!open}>
        {children}
      </div>
    </div>
  )
}
