import { env } from 'config/env'

export function markdownToTelegramHtml(markdown: string): string {
  if (!markdown) return ''

  // 1. Preserve and escape code blocks
  const codeBlocks: string[] = []
  let text = markdown.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, _lang, code) => {
    const escapedCode = code
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    const idx = codeBlocks.length
    codeBlocks.push(`<pre>${escapedCode}</pre>`)
    return `__CODE_BLOCK_${idx}__`
  })

  // 2. Preserve and escape inline code
  const inlineCodes: string[] = []
  text = text.replace(/`([^`]+)`/g, (_, code) => {
    const escapedCode = code
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    const idx = inlineCodes.length
    inlineCodes.push(`<code>${escapedCode}</code>`)
    return `__INLINE_CODE_${idx}__`
  })

  // 3. Escape HTML special characters in the text
  text = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // 4. Convert Markdown formatting to HTML
  // Headers (# Title, ## Title) -> <b>Title</b>
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>')

  // Links [text](url) -> <a href="url">text</a>
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')

  // Bold: **text** or *text*
  text = text.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
  text = text.replace(/(?<=^|[\s(])\*([^*\n]+)\*(?=[\s).,!?;:]|$)/g, '<b>$1</b>')

  // Italic: _text_
  text = text.replace(/(?<=^|[\s(])_([^_\n]+)_(?=[\s).,!?;:]|$)/g, '<i>$1</i>')

  // Strikethrough: ~~text~~
  text = text.replace(/~~([^~]+)~~/g, '<s>$1</s>')

  // 5. Restore inline code and code blocks
  text = text.replace(/__INLINE_CODE_(\d+)__/g, (_, idx) => inlineCodes[Number(idx)] || '')
  text = text.replace(/__CODE_BLOCK_(\d+)__/g, (_, idx) => codeBlocks[Number(idx)] || '')

  return text
}

export interface TelegramInlineButton {
  text: string
  url: string
}

export interface SendMessageOptions {
  threadId?: string | number
  parseMode?: 'Markdown' | 'HTML'
  buttons?: TelegramInlineButton[][]
}

export class TelegramNotifier {
  private readonly botToken: string
  private readonly chatId: string
  private readonly threadId?: string

  constructor(
    botToken = env.TELEGRAM_BOT_TOKEN,
    chatId = env.TELEGRAM_CHAT_ID,
    threadId = env.TELEGRAM_THREAD_ID,
  ) {
    this.botToken = botToken
    this.chatId = chatId
    this.threadId = threadId
  }

  async sendMessage(
    text: string,
    options?: SendMessageOptions,
  ): Promise<boolean> {
    try {
      const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`
      const targetThread = options?.threadId !== undefined ? options.threadId : this.threadId
      const mode = options?.parseMode ?? 'HTML'
      const payloadText = mode === 'HTML' ? markdownToTelegramHtml(text) : text

      const body: Record<string, unknown> = {
        chat_id: this.chatId,
        text: payloadText,
        parse_mode: mode,
      }
      if (options?.buttons && options.buttons.length > 0) {
        body.reply_markup = {
          inline_keyboard: options.buttons.map(row =>
            row.map(btn => ({ text: btn.text, url: btn.url })),
          ),
        }
      }
      if (targetThread) {
        body.message_thread_id =
          typeof targetThread === 'number' ? targetThread : parseInt(targetThread, 10)
      }
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      if (!response.ok) {
        const errorText = await response.text()
        console.warn(
          `[TelegramNotifier] Failed with parse_mode (${response.status}): ${errorText}. Retrying without parse_mode...`,
        )
        delete body.parse_mode
        const retryRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!retryRes.ok) {
          const retryText = await retryRes.text()
          console.error(
            `[TelegramNotifier] Retry without parse_mode failed (${retryRes.status}): ${retryText}`,
          )
          return false
        }
      }
      return true
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[TelegramNotifier] Error sending telegram message: ${message}`)
      return false
    }
  }
}
