import { useState } from 'react'
import { Select, Text, makeStyles, tokens } from '@fluentui/react-components'
import { useTranslation } from 'react-i18next'
import { CategorySelect } from '../../../components/common/CategorySelect'
import { ConfirmDialog } from '../../../components/common/ConfirmDialog'
import { categoryForGame, NON_SFM_CATEGORIES } from './modGame'

const useStyles = makeStyles({
  fields: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
    gap: '8px 12px',
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
  },
  hint: { color: tokens.colorNeutralForeground3 },
})

export function ModGameFields({ game, category, onChange, disabled, hasPendingFiles }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const [pending, setPending] = useState(null)
  const legacy = categoryForGame(game, category) !== category

  function change(nextGame, nextCategory) {
    if (disabled) return
    if (nextCategory !== category && hasPendingFiles) {
      setPending({ game: nextGame, category: nextCategory })
      return
    }
    onChange(nextGame, nextCategory)
  }

  return (
    <>
      <div className={styles.fields}>
        <div className={styles.field}>
          <Text weight="semibold">{t('workshop.modGame')}</Text>
          <Select
            size="small"
            aria-label={t('workshop.modGame')}
            value={game}
            disabled={disabled}
            onChange={(_, { value }) => change(value, categoryForGame(value, category))}
          >
            {!game && <option disabled value="">{t('workshop.gameUnspecified')}</option>}
            <option value="sfm">{t('workshop.gameSfm')}</option>
            <option value="roshutsu_h">Roshutsu_H</option>
            <option value="other">{t('workshop.gameOther')}</option>
          </Select>
        </div>
        <div className={styles.field}>
          <Text weight="semibold">{t('workshop.type')}</Text>
          <CategorySelect
            aria-label={t('workshop.type')}
            categories={game === 'sfm' ? undefined : NON_SFM_CATEGORIES}
            value={category}
            onChange={value => change(game, value)}
            disabled={disabled}
          />
        </div>
      </div>
      {game !== 'sfm' && <Text size={200} className={styles.hint}>{t('workshop.gameLocalHint')}</Text>}
      {legacy && <Text size={200} className={styles.hint}>{t('workshop.gameLegacyType')}</Text>}
      <ConfirmDialog
        open={!!pending}
        title={t('workshop.gameChangeType')}
        confirmText={t('workshop.gameChangeType')}
        confirmDisabled={disabled}
        onClose={() => setPending(null)}
        onConfirm={() => {
          onChange(pending.game, pending.category)
          setPending(null)
        }}
      >
        {t('workshop.gameResetFiles')}
      </ConfirmDialog>
    </>
  )
}
