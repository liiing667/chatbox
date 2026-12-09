import {
  CONVERSATION_PNG_CHANNELS,
  type ConversationPngStartResponse,
} from '@shared/conversation-png'
import { navigateToDynamicPath } from '@/router'
import * as toastActions from '@/stores/toastActions'

/**
 * Trigger a full-length PNG export of one conversation. The heavy work runs in
 * a hidden offscreen renderer plus bounded main-process tile encoding, so the
 * active conversation window stays responsive and operable while exporting.
 *
 * A cancelable job token is acquired up-front. Progress arrives over a dedicated
 * push channel, and the toast's Cancel action aborts a run. Failures never leave
 * a partial file, because the main process publishes via an atomic temp rename.
 */
export async function exportConversationAsPng(sessionId: string, filename: string): Promise<void> {
  const { token } = (await window.electronAPI.invoke(CONVERSATION_PNG_CHANNELS.begin)) as { token: string }

  let toastId = toastActions.add('Exporting conversation as PNG… 0%', null, {
    label: 'Cancel',
    onClick: () => {
      void window.electronAPI.invoke(CONVERSATION_PNG_CHANNELS.cancel, token)
    },
  })
  const unsubscribe = window.electronAPI.onConversationPngProgress((payload) => {
    if (payload.token !== token) return
    const percent = Math.round((payload.rowsEncoded / payload.totalRows) * 100)
    toastActions.remove(toastId)
    toastId = toastActions.add(`Exporting conversation as PNG… ${percent}%`, null, {
      label: 'Cancel',
      onClick: () => {
        void window.electronAPI.invoke(CONVERSATION_PNG_CHANNELS.cancel, token)
      },
    })
  })

  try {
    const response = (await window.electronAPI.invoke(CONVERSATION_PNG_CHANNELS.start, {
      sessionId,
      filename,
      token,
    })) as ConversationPngStartResponse
    if (response.canceled) {
      toastActions.remove(toastId)
      return
    }
    if (!response.ok || !response.filePath) {
      throw new Error(response.error || 'PNG export failed')
    }
    toastActions.remove(toastId)
    toastActions.add('Conversation exported as PNG')
    void navigateToDynamicPath({
      to: '/conversation-png-viewer/',
      search: { path: response.filePath },
    })
  } catch (error) {
    toastActions.remove(toastId)
    toastActions.add(error instanceof Error ? error.message : 'PNG export failed')
  } finally {
    unsubscribe()
  }
}
