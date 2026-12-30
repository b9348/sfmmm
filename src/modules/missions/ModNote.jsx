import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Button, Dialog, DialogSurface, DialogBody, DialogTitle, DialogContent, DialogActions,
  Textarea, Tooltip, Text, tokens,
} from '@fluentui/react-components'
import { Edit20Regular } from '@fluentui/react-icons'
import { noteKey } from './noteKey'
import { reportError } from '../../services/appError'

function readNote(key) {
  try { return localStorage.getItem(key) || '' } catch { return null }
}

export function ModNote({ fullPath, folder }) {
  const storageKey = noteKey(fullPath, folder)
  return <NoteEditor key={storageKey} storageKey={storageKey} name={fullPath.split(/[\\/]/).pop()} />
}

function NoteEditor({ storageKey, name }) {
  const { t } = useTranslation()
  const [note, setNote] = useState(() => readNote(storageKey))
  const [draft, setDraft] = useState(null)
  const [failed, setFailed] = useState(false)
  const label = t(note ? 'workshop.editNote' : 'workshop.addNote')
  function edit() {
    setFailed(false)
    setDraft(note || '')
  }

  function save() {
    const next = draft.trim()
    try {
      if (next) localStorage.setItem(storageKey, next)
      else localStorage.removeItem(storageKey)
      setNote(next)
      setDraft(null)
    } catch (error) {
      reportError(error, { silent: true })
      setFailed(true)
    }
  }

  return (
    <div className="mission-note" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
      {note && <button type="button" className="mission-note-text" title={note} onClick={edit}>{note}</button>}
      <Tooltip content={label} relationship="label">
        <Button size="small" appearance="subtle" icon={<Edit20Regular />}
          style={{ color: note ? tokens.colorBrandForeground1 : undefined }}
          onClick={edit} />
      </Tooltip>
      {draft !== null && (
        <Dialog open onOpenChange={(_, data) => { if (!data.open) setDraft(null) }}>
          <DialogSurface onKeyDown={e => {
            if (e.key === 'Escape') return
            e.stopPropagation()
            if (e.ctrlKey && e.key === 'Enter' && note !== null) save()
          }}>
            <DialogBody>
              <DialogTitle>{label}</DialogTitle>
              <DialogContent>
                <Text weight="semibold" style={{ overflowWrap: 'anywhere' }}>{name}</Text>
                <Textarea aria-label={label} rows={4} value={draft} disabled={note === null}
                  style={{ width: '100%', margin: '8px 0' }}
                  onChange={(_, data) => setDraft(data.value)} />
                {failed || note === null
                  ? <Text role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}>{t('workshop.noteError')}</Text>
                  : <Text size={200}>{t('workshop.noteHint')}</Text>}
              </DialogContent>
              <DialogActions>
                <Button onClick={() => setDraft(null)}>{t('workshop.cancel')}</Button>
                <Button appearance="primary" disabled={note === null} onClick={save}>{t('workshop.save')}</Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </div>
  )
}
