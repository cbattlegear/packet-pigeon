import { conversations, possibleRepeats } from './model.ts'
import { channelMessageBody, channelTextParts, isSelfMention } from './mentions.ts'
import type { RadioData, StoredMessage } from '../storage/index.ts'

export function messageAlert(data: RadioData, message: StoredMessage, ownName: string) {
  if (!message.receipt || message.receipt.kind === 'channel-data'
    || data.readMessages?.includes(message.id) || possibleRepeats(data.messages).has(message.id)) return null
  const conversation = conversations(data).find((item) => item.messages.some((entry) => entry.id === message.id))
  if (!conversation) return null
  if (message.receipt.kind === 'direct-text' && message.receipt.textType === 1) {
    const prefix = message.receipt.senderKeyPrefix.toLowerCase()
    const matches = data.contacts.filter((contact) => contact.publicKey.toLowerCase().startsWith(prefix))
    if (conversation.node || (matches.length === 1 && matches[0].details?.type === 2)) return null
  }
  if (conversation.id.startsWith('direct:') && data.mutedDirectConversations?.includes(conversation.id.slice(0, 19))) return null
  if (message.receipt.kind === 'channel-text') {
    const index = message.receipt.channelIndex
    const channel = data.channels.find((entry) => entry.index === index)
    if (!channel) return null
    const setting = data.channelNotifications?.find((entry) => entry.index === channel.index)
    if (setting && (setting.paused || setting.channelName !== channel.name || setting.mode === 'muted')) return null
    if (setting?.mode === 'mentions' && (!ownName || !channelTextParts(channelMessageBody(message))
      .some((part) => part.kind === 'mention' && isSelfMention(part.name, ownName)))) return null
  }
  return { conversationId: conversation.id, title: conversation.title }
}

export function pageFocused() {
  return !document.hidden && document.hasFocus()
}

let audio: AudioContext | undefined
export function playChime(volume: number) {
  if (!volume || typeof AudioContext === 'undefined') return
  try {
    audio ??= new AudioContext()
    if (audio.state === 'suspended') void audio.resume().catch(() => {})
    const tone = audio.createOscillator()
    const gain = audio.createGain()
    const now = audio.currentTime
    tone.frequency.value = 784
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(volume / 500, now + 0.015)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35)
    tone.connect(gain).connect(audio.destination)
    tone.start()
    tone.stop(now + 0.36)
  } catch {
    // Audio may be unavailable even when desktop notifications work.
  }
}
