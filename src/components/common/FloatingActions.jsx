import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Text, Menu, MenuTrigger, MenuPopover, MenuList, MenuItem, makeStyles, mergeClasses, tokens } from '@fluentui/react-components'
import { NetStatusLight } from './NetStatusLight'

const useStyles = makeStyles({
  container: {
    position: 'fixed',
    bottom: '24px',
    right: '24px',
    zIndex: 1000,
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    alignItems: 'center',
    transitionProperty: 'transform, opacity',
    transitionDuration: tokens.durationSlow,
    transitionTimingFunction: tokens.curveEasyEase,
  },
  // 收起态：整列滑到视口右侧外，同时禁用指针命中，
  // 免得还留在屏幕边缘的按钮被误点（视觉透明 ≠ 点不到）
  containerCollapsed: {
    transform: 'translateX(calc(100% + 32px))',
    opacity: 0,
    pointerEvents: 'none',
  },
  // 半收起（peek）：按钮圆心落到视口右缘，正好只露半个圆。
  // 50% 是容器自身宽度的一半（容器被最宽的 label 撑开），+24px 抵消 right:24px，
  // 二者相加让按钮中轴线贴住视口边缘，与 label 宽度无关。
  // 注意不能写 pointerEvents: 'none'：露出的半圆必须还能 hover 拉出来
  containerPeeked: {
    transform: 'translateX(calc(50% + 24px))',
  },
  item: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '4px',
  },
  actionButton: {
    '&:hover': {
      backgroundColor: tokens.colorNeutralBackground1Hover,
    },
  },
  label: {
    fontSize: tokens.fontSizeSmall,
    color: tokens.colorNeutralForeground2,
    backgroundColor: tokens.colorNeutralBackground1,
    padding: '2px 6px',
    borderRadius: '4px',
    boxShadow: tokens.shadow4,
    whiteSpace: 'nowrap',
    transitionProperty: 'opacity',
    transitionDuration: '160ms',
  },
  // 半收起时 label 淡出，只留一个干净的半圆。label 自身取消命中，
  // 但父级 .item 仍在命中范围里——等于把 hover 热区顺手留宽一点，是有意为之
  labelPeeked: {
    opacity: 0,
    pointerEvents: 'none',
  },
})

/**
 * 悬浮操作按钮组。
 * `light` 可选：替换首位的网络信号灯（页面专属受控灯，如编辑页保活灯）。
 * `collapsed` 可选：移动端阅读模式下由页面的滚动收起 hook 传入，整列向右滑出视口。
 * `peek` 可选：宽屏详情页的空闲半收起——页面不滚动、也没人 hover/点击满 `peekDelay` 后，
 *   整列向右缩到「按钮中轴线贴住视口右缘」（只露半个圆）；hover / 点击 / 滚动 / 聚焦
 *   立刻弹回，停下满 `peekDelay` 再缩回去。窄屏应传 false。
 *   半收起时点一下只弹出、不执行该按钮的动作（防误触），要再点一次才生效。
 * 若某项配置了 `menu: { confirmLabel, cancelLabel, onConfirm }`，
 * 则该按钮按下后弹出 Menu 二次确认（与清除评分同模式），防止误操作。
 */
export function FloatingActions({ items, light, collapsed = false, peek = false, peekDelay = 3000 }) {
  const styles = useStyles()
  const rootRef = useRef(null)
  const [peeked, setPeeked] = useState(false)
  const timerRef = useRef(0)
  // 指针或焦点是否还停在按钮组上（含 Menu 触发后的短暂过渡）
  const insideRef = useRef(false)
  // 本次 pointerdown 是否发生在半收起态：是则拦掉随之而来的 click
  const suppressClickRef = useRef(false)
  // 移动端整列收起优先，两者互斥，避免两个 transform 打架
  const peekEnabled = peek && !collapsed

  const schedule = useCallback(() => {
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(function fire() {
      // 鼠标停在按钮组上就别缩：:hover 直接查 CSS 悬停态，
      // 能兜住「按钮在静止的指针下展开/收回、enter 事件没触发」的情况
      if (insideRef.current || rootRef.current?.matches(':hover')) return
      // Menu 二级确认还开着就别缩走，等下一轮；关闭后由下一轮自然收缩
      if (rootRef.current?.querySelector('[aria-expanded="true"]')) {
        timerRef.current = window.setTimeout(fire, peekDelay)
        return
      }
      setPeeked(true)
    }, peekDelay)
  }, [peekDelay])

  // 任何交互都先展开，再重新计时
  const wake = useCallback(() => {
    setPeeked(false)
    schedule()
  }, [schedule])

  useEffect(() => {
    if (!peekEnabled) {
      window.clearTimeout(timerRef.current)
      return undefined
    }
    // scroll 不冒泡但能在捕获阶段收到：挂在 document 上就不必让调用方传 scrollRef，
    // 页内滚动容器（.scrollArea）滚动同样会触发
    const onScroll = () => wake()
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    schedule()
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true })
      window.clearTimeout(timerRef.current)
    }
  }, [peekEnabled, wake, schedule])

  // 未开启 peek 时不跟踪、也不排计时器（窄屏和其它页面完全没有额外开销）
  const handleEnter = () => {
    if (!peekEnabled) return
    insideRef.current = true
    wake()
  }
  const handleLeave = () => {
    if (!peekEnabled) return
    insideRef.current = false
    schedule()
  }

  // 半收起时点一下只负责弹出，不执行按钮动作（防误触）。
  // 不能靠「按钮滑走后 click 落空」碰运气：pointerdown 时记下当时是否半收起，
  // 本次 click 在捕获阶段整段拦掉；每次 pointerdown 都重写，拖走没产生 click 也不会漏到下次
  const handlePointerDown = () => {
    if (!peekEnabled) return
    suppressClickRef.current = peeked
    insideRef.current = true
    wake()
  }

  const handleClickCapture = (event) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  const renderButton = (item) => (
    <Button
      size="large"
      icon={item.icon}
      appearance={item.appearance || 'outline'}
      shape={item.shape || 'circular'}
      onClick={item.onClick}
      disabled={item.disabled}
      title={item.title ?? item.label}
      style={{
        ...item.style,
        ...((item.appearance || 'outline') !== 'primary' ? { backgroundColor: tokens.colorNeutralBackground1 } : {}),
      }}
      className={(item.appearance || 'outline') !== 'primary' ? styles.actionButton : undefined}
    />
  )

  return (
    <div
      ref={rootRef}
      className={mergeClasses(
        styles.container,
        collapsed ? styles.containerCollapsed : (peekEnabled && peeked ? styles.containerPeeked : undefined),
      )}
      // 非线性过渡：缩回去急起缓收，弹出来带过冲的回弹（y>1 即 overshoot）
      style={peekEnabled ? {
        transitionDuration: peeked ? '460ms' : '320ms',
        transitionTimingFunction: peeked
          ? 'cubic-bezier(0.4, 0, 0.2, 1)'
          : 'cubic-bezier(0.22, 1.36, 0.36, 1)',
      } : undefined}
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
      onPointerDownCapture={handlePointerDown}
      onClickCapture={handleClickCapture}
      onFocusCapture={handleEnter}
      onBlurCapture={handleLeave}
    >
      {/* 数据库网络信号灯：固定首项、无点击交互。页面可传 light 用专属受控灯替换，
          保证同一位置只有一颗灯 */}
      {light ?? <NetStatusLight />}
      {items.map(item => (
        <div key={item.key} className={styles.item}>
          {item.menu ? (
            <Menu>
              <MenuTrigger disableButtonEnhancement>
                {renderButton(item)}
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem onClick={item.menu.onConfirm} disabled={item.disabled}>
                    {item.menu.confirmLabel}
                  </MenuItem>
                  <MenuItem>
                    {item.menu.cancelLabel}
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
          ) : renderButton(item)}
          {item.label && (
            <Text className={mergeClasses(styles.label, peekEnabled && peeked ? styles.labelPeeked : undefined)}>
              {item.label}
            </Text>
          )}
        </div>
      ))}
    </div>
  )
}
