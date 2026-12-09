import type { BackupPreview, BackupSessionDecision } from '@chatbox/core/backup-v3'
import {
  Alert,
  Badge,
  Button,
  Group,
  Radio,
  ScrollArea,
  SegmentedControl,
  Stack,
  Table,
  Text,
  ThemeIcon,
} from '@mantine/core'
import { IconAlertTriangle, IconFile, IconFilePlus } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BackupDialog } from './BackupDialog'

export interface RestoreChoices {
  excludedSessionIds: Set<string>
  sessionDecisions: Map<string, BackupSessionDecision>
}

interface Props {
  opened: boolean
  fileName: string
  preview: BackupPreview
  busy: boolean
  onCancel: () => void
  onConfirm: (choices: RestoreChoices) => void
}

type Filter = 'all' | 'new' | 'conflict'

function formatBytes(bytes: number): string {
  if (!bytes) return '0 MB'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function RestoreConfirmDialog({ opened, fileName, preview, busy, onCancel, onConfirm }: Props) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState<Filter>('all')
  const [decisions, setDecisions] = useState<Map<string, BackupSessionDecision>>(new Map())

  const conflictCount = useMemo(() => preview.sessions.filter((session) => session.conflict).length, [preview])
  const newCount = preview.sessions.length - conflictCount
  const globalsNotice = t(
    'Settings and copilots included in the backup replace local values after you confirm. Nothing changes before then.'
  )
  const visible = preview.sessions.filter((session) =>
    filter === 'all' ? true : filter === 'new' ? !session.conflict : session.conflict
  )

  const decisionFor = (id: string, conflict: boolean): BackupSessionDecision =>
    decisions.get(id) ?? (conflict ? 'use-backup' : 'use-backup')

  const setDecision = (id: string, value: BackupSessionDecision) =>
    setDecisions((current: Map<string, BackupSessionDecision>) => {
      const next = new Map(current)
      next.set(id, value)
      return next
    })

  const applyToAllConflicts = (value: BackupSessionDecision) =>
    setDecisions((current: Map<string, BackupSessionDecision>) => {
      const next = new Map(current)
      for (const session of preview.sessions) if (session.conflict) next.set(session.id, value)
      return next
    })

  const confirm = () => {
    const excludedSessionIds = new Set<string>()
    const sessionDecisions = new Map<string, BackupSessionDecision>()
    for (const session of preview.sessions) {
      const decision = decisionFor(session.id, session.conflict)
      if (decision === 'keep-local') excludedSessionIds.add(session.id)
      else sessionDecisions.set(session.id, decision)
    }
    onConfirm({ excludedSessionIds, sessionDecisions })
  }

  return (
    <BackupDialog
      opened={opened}
      onClose={busy ? () => {} : onCancel}
      title={t('Review and confirm restore')}
      footer={
        <>
          <Button variant="default" onClick={onCancel} disabled={busy}>
            {t('Cancel')}
          </Button>
          <Button onClick={confirm} loading={busy} disabled={!preview.complete}>
            {t('Restore selected data')}
          </Button>
        </>
      }
    >
      <Stack gap="md">
        <Text size="sm" fw={500} style={{ overflowWrap: 'anywhere' }}>
          {fileName}
        </Text>
        {!preview.complete ? (
          <Alert
            color="chatbox-error"
            icon={<IconAlertTriangle size={18} />}
            title={t('This backup cannot be restored')}
          >
            <Text size="sm">{preview.integrityError ?? t('The backup is incomplete or damaged.')}</Text>
            <Text size="sm" mt="xs">
              {t('No local data has been changed. Pick another file and try again.')}
            </Text>
          </Alert>
        ) : null}
        <Text size="sm" c="dimmed">
          {t('{{newCount}} new conversations, {{conflictCount}} conversations that already exist on this device.', {
            newCount,
            conflictCount,
          })}
        </Text>
        {preview.resources.count ? (
          <Text size="sm" c="dimmed">
            {t('{{count}} attachments ({{size}}) are included and verified before anything is restored.', {
              count: preview.resources.count,
              size: formatBytes(preview.resources.bytes),
            })}
          </Text>
        ) : null}
        {preview.globals.settings || preview.globals.copilots ? (
          <Alert color="chatbox-warning" variant="light">
            <Text size="sm">{globalsNotice}</Text>
          </Alert>
        ) : null}
        {preview.sessions.length ? (
          <>
            {conflictCount ? (
              <Stack gap={4}>
                <Text size="xs" c="dimmed">
                  {t('Apply to all conflicts')}
                </Text>
                <Group gap="xs">
                  <Button variant="light" size="compact-xs" onClick={() => applyToAllConflicts('use-backup')}>
                    {t('Use backup for all')}
                  </Button>
                  <Button variant="light" size="compact-xs" onClick={() => applyToAllConflicts('keep-local')}>
                    {t('Keep local for all')}
                  </Button>
                  <Button variant="light" size="compact-xs" onClick={() => applyToAllConflicts('save-copy')}>
                    {t('Save all as copies')}
                  </Button>
                </Group>
              </Stack>
            ) : null}
            <SegmentedControl
              size="xs"
              value={filter}
                              onChange={(value: string) => setFilter(value as Filter)}
              data={[
                { label: t('All ({{count}})', { count: preview.sessions.length }), value: 'all' },
                { label: t('New ({{count}})', { count: newCount }), value: 'new' },
                { label: t('Conflicts ({{count}})', { count: conflictCount }), value: 'conflict' },
              ]}
            />
            <ScrollArea.Autosize mah={340} type="auto">
              <Table striped verticalSpacing="xs" horizontalSpacing="sm" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>{t('Conversation')}</Table.Th>
                    <Table.Th style={{ minWidth: 260 }}>{t('Restore action')}</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {visible.map((session) => {
                    const decision = decisionFor(session.id, session.conflict)
                    return (
                      <Table.Tr key={session.id}>
                        <Table.Td>
                          <Stack gap={2}>
                            <Text size="sm" fw={500} style={{ overflowWrap: 'anywhere' }}>
                              {session.name}
                            </Text>
                            <Text size="xs" c="dimmed">
                              {t('{{count}} messages', { count: session.messageCount })}
                            </Text>
                            {session.conflict ? (
                              <Badge
                                size="xs"
                                color="chatbox-warning"
                                leftSection={
                                  <ThemeIcon size={12} color="chatbox-warning" variant="transparent">
                                    <IconAlertTriangle size={12} />
                                  </ThemeIcon>
                                }
                              >
                                {t('Local: {{name}}', { name: session.localName ?? session.id })}
                              </Badge>
                            ) : (
                              <Badge
                                size="xs"
                                color="chatbox-success"
                                variant="light"
                                leftSection={<IconFilePlus size={12} />}
                              >
                                {t('New')}
                              </Badge>
                            )}
                          </Stack>
                        </Table.Td>
                        <Table.Td>
                          {session.conflict ? (
                            <Radio.Group
                              value={decision}
                              onChange={(value: string) => setDecision(session.id, value as BackupSessionDecision)}
                            >
                              <Stack gap={4}>
                                <Radio value="use-backup" label={t('Use backup (replace local)')} size="xs" />
                                <Radio value="keep-local" label={t('Keep local (skip this one)')} size="xs" />
                                <Radio value="save-copy" label={t('Save as a new copy')} size="xs" />
                              </Stack>
                            </Radio.Group>
                          ) : (
                            <Radio.Group
                              value={decision === 'keep-local' ? 'keep-local' : 'use-backup'}
                              onChange={(value: string) => setDecision(session.id, value as BackupSessionDecision)}
                            >
                              <Stack gap={4}>
                                <Radio
                                  value="use-backup"
                                  label={
                                    <span>
                                      <IconFile size={12} style={{ marginRight: 4 }} />
                                      {t('Add from backup')}
                                    </span>
                                  }
                                  size="xs"
                                />
                                <Radio value="keep-local" label={t('Skip')} size="xs" />
                              </Stack>
                            </Radio.Group>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    )
                  })}
                </Table.Tbody>
              </Table>
            </ScrollArea.Autosize>
          </>
        ) : (
          <Text size="sm" c="dimmed">
            {t('This backup contains no conversations.')}
          </Text>
        )}
      </Stack>
    </BackupDialog>
  )
}
