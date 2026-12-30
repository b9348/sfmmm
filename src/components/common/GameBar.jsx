import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { TabList, Tab, ToggleButton, makeStyles, tokens } from '@fluentui/react-components'
import { Grid20Regular, List20Regular } from '@fluentui/react-icons'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { NarrowMenuButton } from './NarrowMenuButton'

const useStyles = makeStyles({
  row: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flexShrink: 0 },
  tabs: { minWidth: 0, flex: 1, overflowX: 'auto', scrollbarWidth: 'thin' },
  modes: {
    display: 'flex', flexShrink: 0, padding: '2px',
    borderRadius: tokens.borderRadiusMedium,
    border: '1px solid ' + tokens.colorNeutralStroke2,
    backgroundColor: tokens.colorNeutralBackground1,
  },
})

export function GameBar({ game, onGameChange, list, onListChange, local = false, children }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const narrow = useMediaQuery('(max-width: 768px)')
  const tabs = useRef(null)
  useEffect(() => {
    tabs.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [game])
  const showDisabled = !useMediaQuery('(max-width: 440px)')
  const hint = local ? t('workshop.localOnly') : t('workshop.gameFilterHint')
  return (
    <div className={styles.row}>
      <NarrowMenuButton />
      <TabList ref={tabs} className={styles.tabs} aria-label={t('workshop.modGame')}
        size={narrow ? 'small' : 'medium'} selectedValue={game}
        onTabSelect={(_, data) => onGameChange?.(data.value)}>
        {!local && <Tab value="all">{t('workshop.gameAll')}</Tab>}
        <Tab value="sfm">{narrow ? 'SFM' : t('workshop.gameSfm')}</Tab>
        {(!local || showDisabled) && (
          <>
            <Tab value="roshutsu_h" title={hint} disabled={local}>Roshutsu_H</Tab>
            <Tab value="other" title={hint} disabled={local}>{t('workshop.gameOther')}</Tab>
          </>
        )}
      </TabList>
      {onListChange && (
        <div className={styles.modes}>
          {[false, true].map(mode => {
            const label = t(mode ? 'workshop.viewList' : 'workshop.viewGrid')
            return (
              <ToggleButton key={label} size="small" appearance="subtle" checked={list === mode}
                aria-label={label} title={label} icon={mode ? <List20Regular /> : <Grid20Regular />}
                onClick={() => onListChange(mode)}>
                {!narrow && label}
              </ToggleButton>
            )
          })}
        </div>
      )}
      {children}
    </div>
  )
}
