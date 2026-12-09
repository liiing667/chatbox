import { resolveSessionMode } from '@chatbox/core/session/mode-policy'
import NiceModal from '@ebay/nice-modal-react'
import { ActionIcon, Badge, Button, Checkbox, Flex, Loader, Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { SessionHeader, SessionThreadBrief } from '@shared/types'
import { IconDots, IconEdit, IconFileExport, IconSwitch, IconTrash } from '@tabler/icons-react'
import clsx from 'clsx'
import { useAtomValue } from 'jotai'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { currentSessionIdAtom } from '@/stores/atoms'
import { uiStore } from '@/stores/uiStore'
import { rendererApplication } from '@/app/renderer-application'
import { useSessionAgentMode } from '@/stores/session/agent-mode'
import {
  moveThreadsToConversations,
  removeThread,
  switchThread as switchThreadAction,
  undoMoveThreadsToConversations,
} from '@/stores/session/threads'
import * as toastActions from '@/stores/toastActions'
import ActionMenu from '../ActionMenu'
import { ScalableIcon } from '../common/ScalableIcon'

/**
 * Threads of the conversation, newest last. Selecting one scrolls to it.
 * Hosted by the side panel and the small-screen conversation sheet.
 */
export default function ThreadHistoryList({
  session,
  onNavigate,
  inlineMenus,
}: {
  session: SessionHeader
  onNavigate?: () => void
  /** Renders thread menus inside the list, for hosts such as a modal sheet that block the page outside. */
  inlineMenus?: boolean
}) {
  const { t } = useTranslation()
  const agentModeEntry = useSessionAgentMode(session.id)
  const sessionMode = resolveSessionMode(agentModeEntry.value)

  const query = rendererApplication.sessionHooks.useSessionThreads(session.id)
  const [selecting, setSelecting] = useState(false)
  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(new Set())
  const threadList = useMemo(
    () =>
      query.threads.map((thread) => ({
        id: thread.threadId,
        name: thread.name ?? session.name,
        messageCount: thread.summary?.messageCount,
        firstMessageId: thread.rootMessageId ?? undefined,
        createdAtLabel: new Date(thread.createdAt).toLocaleDateString(),
      })),
    [query.threads, session.name]
  )
  const gotoThreadMessage = useCallback(
    (threadId: string) => {
      const navigation = uiStore.getState().transcriptNavigation
      if (navigation?.sessionId === session.id) void navigation.viewThread(threadId)
      onNavigate?.()
    },
    [session.id, onNavigate]
  )

  const handleSwitchThread = useCallback(
    (threadId: string) => {
      void switchThreadAction(session.id, threadId)
      onNavigate?.()
    },
    [session.id, onNavigate]
  )
  const handleExportThread = useCallback(
    (threadId: string) => {
      onNavigate?.()
      void NiceModal.show('export-chat', { thread: { sessionId: session.id, threadId } })
    },
    [session.id, onNavigate]
  )

  const toggleSelected = useCallback((threadId: string) => {
    setSelectedThreadIds((current) => {
      const next = new Set(current)
      if (next.has(threadId)) next.delete(threadId)
      else next.add(threadId)
      return next
    })
  }, [])

  const handleMoveSelected = useCallback(async () => {
    const ids = [...selectedThreadIds]
    if (!ids.length) return
    try {
      const targets = await moveThreadsToConversations(session.id, ids)
      if (!targets?.length) return
      onNavigate?.()
      setSelecting(false)
      setSelectedThreadIds(new Set())
      toastActions.add(t('Threads moved to conversations'), 8000, {
        label: t('Undo'),
        onClick: () => {
          void undoMoveThreadsToConversations(session.id, targets)
        },
      })
    } catch (error) {
      console.error('Failed to move threads:', error)
      toastActions.add(t('Failed to move threads'))
    }
  }, [onNavigate, selectedThreadIds, session.id, t])

  if (query.isLoading) return <Loader size="xs" />
  if (query.isError) return <Button onClick={() => void query.refetch()}>{t('Try Again')}</Button>
  if (threadList.length === 0) {
    return (
      <Text fz={13} c="chatbox-tertiary" ta="center" py="xl">
        {t('No threads yet')}
      </Text>
    )
  }

  return (
    <div className="flex flex-col gap-0.5" data-testid={TestId.session.threadHistoryList}>
      <Flex gap="xs" justify="space-between" align="center" className="px-2">
        {selecting ? (
          <>
            <Text fz={12}>
              {t('{{count}} selected', { count: selectedThreadIds.size })}
            </Text>
            <Flex gap="xs">
              <Button size="compact-xs" variant="subtle" onClick={() => {
                setSelecting(false)
                setSelectedThreadIds(new Set())
              }}>
                {t('Cancel')}
              </Button>
              <Button
                data-testid="session-thread-move-selected"
                size="compact-xs"
                disabled={selectedThreadIds.size === 0}
                onClick={() => void handleMoveSelected()}
              >
                {t('Move Selected')}
              </Button>
            </Flex>
          </>
        ) : (
          <>
            <span />
            <Button
              data-testid="session-thread-organize"
              size="compact-xs"
              variant="subtle"
              onClick={() => setSelecting(true)}
            >
              {t('Organize Threads')}
            </Button>
          </>
        )}
      </Flex>
      {threadList.map((thread) => (
        <ThreadItem
          key={thread.id}
          thread={thread}
          goto={gotoThreadMessage}
          switchThread={handleSwitchThread}
          exportThread={handleExportThread}
          allowStructureActions={sessionMode === 'chat'}
          sessionId={session.id}
          inlineMenu={inlineMenus}
          selecting={selecting}
          selected={selectedThreadIds.has(thread.id)}
          onToggleSelected={toggleSelected}
        />
      ))}
      {query.hasNextPage && (
        <Button variant="subtle" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {t('Load More')}
        </Button>
      )}
    </div>
  )
}

function ThreadItem(props: {
  thread: Omit<SessionThreadBrief, 'firstMessageId' | 'messageCount'> & {
    firstMessageId?: string
    messageCount?: number
  }
  goto(threadId: string): void
  switchThread(threadId: string): void
  exportThread(threadId: string): void
  allowStructureActions: boolean
  sessionId: string
  inlineMenu?: boolean
  selecting?: boolean
  selected?: boolean
  onToggleSelected?(threadId: string): void
}) {
  const { t } = useTranslation()
  const {
    thread,
    goto,
    switchThread,
    exportThread,
    allowStructureActions,
    sessionId,
    inlineMenu,
    selecting,
    selected,
    onToggleSelected,
  } = props
  const threadName = thread.name || t('New Thread')
  const currentSessionId = useAtomValue(currentSessionIdAtom)
  const isSmallScreen = useIsSmallScreen()

  const [menuOpened, setMenuOpened] = useState(false)

  const onEditButtonClick = useCallback(() => {
    void NiceModal.show('thread-name-edit', { sessionId: currentSessionId, threadId: thread.id })
  }, [currentSessionId, thread.id])

  const onSwitchButtonClick = useCallback(() => {
    switchThread(thread.id)
  }, [switchThread, thread.id])

  return (
    <Flex
      gap="sm"
      align="center"
      onClick={() => {
        if (selecting) {
          onToggleSelected?.(thread.id)
          return
        }
        goto(thread.id)
      }}
      className={clsx(
        'group/thread-item cursor-pointer rounded-md px-2 hover:bg-chatbox-background-gray-secondary',
        isSmallScreen ? 'min-h-11' : 'min-h-8'
      )}
    >
      <Badge color="chatbox-tertiary" size="xs">
        {thread.messageCount}
      </Badge>
      {selecting && (
        <Checkbox
          data-testid="session-thread-select"
          size="xs"
          checked={selected}
          onClick={(event) => event.stopPropagation()}
          onChange={() => onToggleSelected?.(thread.id)}
          aria-label={threadName}
        />
      )}
      {/* <Text size="xs" c="chatbox-tertiary">
        {thread.messageCount}
      </Text> */}
      <Text fz={isSmallScreen ? 14 : 13} lineClamp={1} flex={1}>
        {threadName} ({thread.createdAtLabel})
      </Text>
      <ActionMenu
        position="bottom"
        type="desktop"
        withinPortal={!inlineMenu}
        items={[
          { text: t('Edit Thread Name'), icon: IconEdit, onClick: onEditButtonClick },
          { text: t('Export Chat'), icon: IconFileExport, onClick: () => exportThread(thread.id) },
          ...(allowStructureActions
            ? [
                { text: t('Switch'), icon: IconSwitch, onClick: onSwitchButtonClick },
                {
                  divider: true as const,
                },
                {
                  doubleCheck: true,
                  text: t('Delete'),
                  icon: IconTrash,
                  onClick: () => {
                    if (!currentSessionId) {
                      return
                    }
                    return removeThread(sessionId, thread.id)
                  },
                },
              ]
            : []),
        ]}
        opened={menuOpened}
        onChange={(opened) => setMenuOpened(opened)}
      >
        <ActionIcon
          variant="transparent"
          color="chatbox-primary"
          className={isSmallScreen || menuOpened ? '' : 'group-hover/thread-item:visible invisible'}
          onClick={(e) => e.stopPropagation()}
        >
          <ScalableIcon icon={IconDots} />
        </ActionIcon>
      </ActionMenu>
    </Flex>
  )
}
