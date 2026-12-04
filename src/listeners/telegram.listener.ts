import { env } from 'config/env'
import { AIGatewayClient } from 'ai/gateway'
import { AppsCollector } from 'collectors/apps'
import { LokiCollector } from 'collectors/loki'
import { checkMonitorsHealth } from 'collectors/probe'
import { setTimeout as sleep } from 'node:timers/promises'
import { DailyDigestUseCase } from 'usecases/daily-digest'
import { IncidentRCAUseCase } from 'usecases/incident-rca'
import { PrometheusCollector } from 'collectors/prometheus'
import { ServerCollector } from 'collectors/server'
import { TempoCollector } from 'collectors/tempo'
import { DeploymentsCollector } from 'collectors/deployments'
import {
  GitHubCollector,
  REPO_ALIASES,
  MONITORED_REPOSITORIES,
  formatAuthorTag,
} from 'collectors/github'
import { AuditPullRequestUseCase } from 'usecases/audit-pull-request'
import { SearchConsoleCollector } from 'collectors/search-console'
import { PageSpeedCollector } from 'collectors/pagespeed'
import { SecurityCollector } from 'collectors/security'

interface TelegramUpdate {
  update_id: number
  message?: {
    message_id: number
    message_thread_id?: number
    chat: { id: number | string }
    text?: string
    from?: { first_name?: string }
  }
}

export class TelegramListener {
  private isRunning = false
  private offset = 0
  private readonly botToken = env.TELEGRAM_BOT_TOKEN
  private readonly targetChatId = String(env.TELEGRAM_CHAT_ID)
  private readonly targetThreadId = env.TELEGRAM_THREAD_ID
    ? parseInt(env.TELEGRAM_THREAD_ID, 10)
    : undefined

  private readonly dailyDigest = new DailyDigestUseCase()
  private readonly incidentRCA = new IncidentRCAUseCase()
  private readonly prometheus = new PrometheusCollector()
  private readonly loki = new LokiCollector()
  private readonly apps = new AppsCollector()
  private readonly ai = new AIGatewayClient()
  private readonly server = new ServerCollector()
  private readonly github = new GitHubCollector()
  private readonly tempo = new TempoCollector()
  private readonly auditPR = new AuditPullRequestUseCase()
  private readonly searchConsole = SearchConsoleCollector.getInstance()
  private readonly pageSpeed = PageSpeedCollector.getInstance()
  private readonly security = new SecurityCollector()

  async start() {
    this.isRunning = true
    console.log(
      '🤖 [TelegramListener] Long polling iniciado para comandos (/apps, /app, /snapshot, /health)...',
    )

    while (this.isRunning) {
      try {
        const url = `https://api.telegram.org/bot${this.botToken}/getUpdates?offset=${this.offset}&timeout=20`
        const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
        if (!res.ok) {
          await sleep(3000)
          continue
        }

        const data = (await res.json()) as { ok: boolean; result: TelegramUpdate[] }
        if (!data.ok || !Array.isArray(data.result)) {
          continue
        }

        for (const update of data.result) {
          this.offset = update.update_id + 1
          if (update.message?.text) {
            await this.handleMessage(update.message)
          }
        }
      } catch (err: unknown) {
        const isTimeout =
          err instanceof Error &&
          (err.name === 'TimeoutError' || err.message?.toLowerCase().includes('timeout'))
        if (!isTimeout) {
          console.warn(
            '[TelegramListener] Polling error, retrying in 3s...',
            err instanceof Error ? err.message : err,
          )
        }
        await sleep(3000)
      }
    }
  }

  stop() {
    this.isRunning = false
  }

  private async reply(
    chatId: string | number,
    text: string,
    replyToMsgId?: number,
    threadId?: number,
  ) {
    const targetThread = threadId ?? this.targetThreadId
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: 'Markdown',
    }
    if (replyToMsgId) body.reply_to_message_id = replyToMsgId
    if (targetThread) body.message_thread_id = targetThread

    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      if (!res.ok) {
        const errText = await res.text()
        console.warn(
          `[TelegramListener] SendMessage Markdown failed (${res.status}): ${errText}. Retrying as plain text...`,
        )

        // Fallback: remove parse_mode se o markdown do LLM contiver entidades inválidas
        delete body.parse_mode
        const retryRes = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })

        if (!retryRes.ok) {
          console.error(`[TelegramListener] Plain text retry also failed: ${await retryRes.text()}`)
        } else {
          console.log('[TelegramListener] Message delivered successfully as plain text fallback.')
        }
      } else {
        console.log('[TelegramListener] Message delivered successfully to Telegram.')
      }
    } catch (err: unknown) {
      console.error('[TelegramListener] Reply network error:', err)
    }
  }

  private async sendTyping(chatId: string | number, threadId?: number) {
    try {
      const targetThread = threadId ?? this.targetThreadId
      const body: Record<string, unknown> = { chat_id: chatId, action: 'typing' }
      if (targetThread) body.message_thread_id = targetThread

      await fetch(`https://api.telegram.org/bot${this.botToken}/sendChatAction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    } catch {
      // Ignora erro de typing
    }
  }

  private async handleMessage(msg: NonNullable<TelegramUpdate['message']>) {
    const text = msg.text?.trim() ?? ''
    const chatId = String(msg.chat.id)

    // Apenas responde no chat configurado
    if (chatId !== this.targetChatId && !chatId.endsWith(this.targetChatId.replace(/^-100/, ''))) {
      return
    }

    if (!text.startsWith('/')) {
      return
    }

    const [cmdWithBot, ...args] = text.split(' ')
    const cmd = cmdWithBot.split('@')[0].toLowerCase()
    const query = args.join(' ').trim()
    const threadId = msg.message_thread_id

    console.log(
      `[TelegramListener] Incoming command: "${cmd}" from ${msg.from?.first_name ?? 'user'} (thread: ${threadId ?? 'root'})`,
    )

    await this.sendTyping(chatId, threadId)

    try {
      if (cmd === '/help' || cmd === '/start') {
        const helpMsg = `🤖 *SigaPro SRE Copilot — Guia de Comandos*

📦 *Aplicações de Negócio*
• \`/apps\` (ou \`/services\`) — Painel consolidado das aplicações (Gateway, API e App) com tempo de resposta, workers e alertas.

• \`/app <nome>\` — Raio-X detalhado de uma aplicação específica:
   ↳ \`/app payments\` (status dos 7 workers em background)
   ↳ \`/app sigapro\` (latência da API e erros recentes no Loki)
   ↳ \`/app front\` (latência do Next.js, memória Heap/RSS e erros no Loki)

• \`/deploys\` (ou \`/releases\`) — Histórico dos últimos deploys realizados pelo Coolify com status e autor.

🚀 *Pull Requests & CI/CD*
• \`/prs\` (ou \`/pulls\`) — Lista PRs abertos no backend, frontend e payments com status de evidências.
• \`/pr <repo> <numero>\` (ou \`/audit\`) — Raio-X e re-auditoria de qualidade de um PR com diagnóstico e checklist.
   ↳ _Ex:_ \`/pr api 117\` ou \`/pr front 240\`
🖥️ *Infraestrutura do Servidor*
• \`/server\` (ou \`/host\`) — Diagnóstico do servidor em tempo real (CPU, Load, RAM, Disco e Top aplicações que mais consom memória).
• \`/security\` (ou \`/sec\`) — Auditoria de segurança e invasão: logins SSH, tentativas bloqueadas, comandos sudo e varredura de processos maliciosos/mineradores.
🧠 *Diagnóstico com Inteligência Artificial*
• \`/snapshot <sua pergunta>\` (ou \`/sre\`) — Cruza métricas do Prometheus, logs do Loki e status dos apps com o OmniRoute AI Gateway para responder qualquer dúvida técnica em linguagem natural.
   ↳ _Ex:_ \`/snapshot a api caiu?\` ou \`/snapshot o checkout tá lento?\`

• \`/trace <trace_id>\` — Busca a árvore de spans no Grafana Tempo e gera a Análise de Causa Raiz (RCA) explicando o span exato que travou.

📊 *Rotinas & Telemetria*
• \`/digest\` — Dispara sob demanda o Daily SRE Digest com o resumo executivo de uptime, taxa de erros e latência das últimas 24h.
• \`/health\` (ou \`/status\`) — Testa a conectividade interna e a latência de rede da stack de observabilidade (Prometheus, Tempo, Loki e OmniRoute).

📈 *SEO & Performance Web*
• \`/seo [dominio]\` (ou \`/gsc\`) — Resumo de SEO no Google Search Console (geral ou filtrado por domínio, ex: \`/seo ofertas\` ou \`/seo ofertyza.com.br\`).
• \`/pagespeed [url] [desktop]\` (ou \`/psi\`) — Resumo de performance do portfólio (sem args) ou auditoria Lighthouse profunda de qualquer URL (Scores 0-100, LCP, CLS, TBT).`
        return this.reply(chatId, helpMsg, msg.message_id, threadId)
      }

      if (cmd === '/apps' || cmd === '/services') {
        const appReports = await this.apps.getAllApps()
        let msgText = `📦 *Painel das Aplicações de Negócio:*\n\n`

        for (const app of appReports) {
          const icon = app.status === 'UP' ? '✅' : '❌'
          const latency = app.latencyMs !== undefined ? `(${app.latencyMs}ms)` : ''
          msgText += `${icon} *${app.name}*: ${app.status} ${latency}\n`
          msgText += `   ↳ _URL_: \`${app.url}\`\n`

          if (app.key?.startsWith('payments') && app.details?.workers) {
            const workers = app.details.workers as Record<
              string,
              { status: string; restarts: number }
            >
            const runningCount = Object.values(workers).filter(w => w.status === 'running').length
            const total = Object.keys(workers).length
            msgText += `   ↳ _Workers_: ${runningCount}/${total} ativos\n`
          }

          if (app.recentErrors && app.recentErrors.length > 0) {
            msgText += `   ⚠️ _Erros recentes no Loki_: ${app.recentErrors.length} ocorrência(s)\n`
          } else if (app.key === 'sigapro-api') {
            msgText += `   ↳ _Erros no Loki_: Nenhum nos últimos 15 min\n`
          }

          if (app.error) {
            msgText += `   ❌ _Erro_: ${app.error}\n`
          }
          msgText += `\n`
        }

        return this.reply(chatId, msgText, msg.message_id, threadId)
      }
      if (cmd === '/deploys' || cmd === '/releases') {
        const report = await DeploymentsCollector.getInstance().getRecentDeployments24h(24)
        if (report.deployments.length === 0) {
          const noteSuffix = report.note ? `\n\nℹ️ _${report.note}_` : ''
          return this.reply(
            chatId,
            `📦 *Histórico de Deploys (24h):* Nenhum deploy encontrado.${noteSuffix}`,
            msg.message_id,
            threadId,
          )
        }

        let text = `📦 *Deploys das Últimas 24h (${report.source}):*\n\n`
        for (const d of report.deployments.slice(0, 8)) {
          const icon = d.status === 'SUCCESS' ? '🚀' : d.status === 'FAILED' ? '🔴' : '⏳'
          text += `${icon} *${d.application}* (${d.environment})\n`
          if (d.commit)
            text += `   ↳ _Commit_: \`${d.commit}\`${d.author ? ` por ${d.author}` : ''}\n`
          if (d.triage?.summary) text += `   ↳ _Diagnóstico_: ${d.triage.summary}\n`
          text += `   ↳ _Hora_: ${d.timestamp}\n\n`
        }

        return this.reply(chatId, text, msg.message_id, threadId)
      }
      if (cmd === '/prs' || cmd === '/pulls') {
        await this.sendTyping(chatId, threadId)
        let msgText = `📋 *Pull Requests Abertos na Envolva TI:*\n\n`
        let totalCount = 0

        for (const target of MONITORED_REPOSITORIES) {
          const pulls = await this.github.listOpenPullRequests(target.repo)
          if (pulls.length > 0) {
            msgText += `📦 *${target.name}* (\`${target.alias}\`):\n`
            for (const p of pulls) {
              totalCount++
              const authorTag = formatAuthorTag(p.author)
              let statusLabel = '⚠️ Pendente'
              if (p.labels.includes('status: ready-for-review')) {
                statusLabel = '✅ Pronto'
              } else if (p.draft) {
                statusLabel = '📝 Draft'
              }
              msgText += `  • *#${p.number}:* [${p.title}](${p.url})\n`
              msgText += `    ↳ Autor: ${authorTag} | Status: *${statusLabel}*\n`
            }
            msgText += `\n`
          }
        }

        if (totalCount === 0) {
          return this.reply(
            chatId,
            '✅ *Nenhum Pull Request aberto* nos repositórios monitorados!',
            msg.message_id,
            threadId,
          )
        }

        msgText += `💡 _Dica: Digite \`/pr <repo> <numero>\` para ver a auditoria de qualidade detalhada de um PR._`
        return this.reply(chatId, msgText, msg.message_id, threadId)
      }

      if (cmd === '/pr' || cmd === '/audit') {
        const parts = query.trim().split(/\s+/)
        if (!query.trim() || parts.length === 0) {
          return this.reply(
            chatId,
            '⚠️ *Informe o repositório e o número do PR.*\n\nExemplos:\n• `/pr api 117`\n• `/pr front 240`\n• `/pr pay 10`',
            msg.message_id,
            threadId,
          )
        }

        let repoKey = 'api'
        let prNumStr = parts[0]

        if (parts.length >= 2) {
          repoKey = parts[0].toLowerCase()
          prNumStr = parts[1]
        }

        const repoFullName =
          REPO_ALIASES[repoKey] || (repoKey.includes('/') ? repoKey : 'envolvati/sigapro-api')
        const prNumber = parseInt(prNumStr.replace('#', ''), 10)

        if (isNaN(prNumber) || prNumber <= 0) {
          return this.reply(
            chatId,
            `❌ Número de PR inválido: "${prNumStr}". Exemplo correto: \`/pr api 117\``,
            msg.message_id,
            threadId,
          )
        }

        await this.sendTyping(chatId, threadId)
        const prDetails = await this.github.getPullRequest(repoFullName, prNumber)
        if (!prDetails) {
          return this.reply(
            chatId,
            `❌ Não foi possível encontrar o PR #${prNumber} em \`${repoFullName}\` no GitHub.`,
            msg.message_id,
            threadId,
          )
        }

        const files = await this.github.getPullFiles(repoFullName, prNumber)

        const audit = await this.auditPR.execute({
          repository: repoFullName,
          pullNumber: prDetails.number,
          title: prDetails.title,
          body: prDetails.body,
          author: prDetails.author,
          baseBranch: prDetails.baseBranch,
          headBranch: prDetails.headBranch,
          changedFilesCount: prDetails.changedFilesCount,
          changedFiles: files,
        })

        const statusIcon = audit.isApproved ? '✅' : '⚠️'
        const verdictLabel = audit.isApproved ? 'APROVADO' : 'PENDENTE DE EVIDÊNCIAS'
        const authorTag = formatAuthorTag(prDetails.author)

        let replyText = `🤖 *[PR GATEKEEPER] Raio-X do PR #${prNumber}*\n\n`
        replyText += `📦 *Repositório:* \`${repoFullName}\`\n`
        replyText += `👤 *Autor:* ${authorTag}\n`
        replyText += `🔖 *Título:* \`${prDetails.title}\`\n\n`
        replyText += `🎯 *Veredito:* ${statusIcon} *${verdictLabel}* (Nota: ${audit.score}/100)\n`
        replyText += `📝 *Resumo:* ${audit.summary}\n`

        if (audit.missingItems && audit.missingItems.length > 0) {
          replyText += `\n⚠️ *O que precisa ser ajustado:*\n`
          for (const item of audit.missingItems) {
            replyText += `• ${item}\n`
          }
          replyText += `\n👀 ${authorTag}, dê uma olhada no feedback acima!`
        }

        return this.reply(chatId, replyText, msg.message_id, threadId)
      }

      if (cmd === '/app') {
        const target = query.toLowerCase()
        if (!target) {
          return this.reply(
            chatId,
            '⚠️ Informe a aplicação. Exemplo: `/app payments` ou `/app sigapro`',
            msg.message_id,
            threadId,
          )
        }

        let report
        if (target.includes('pay') || target.includes('gate') || target.includes('envolv')) {
          const isHml = target.includes('hml') || target.includes('stag')
          report = await this.apps.checkPaymentsGateway(isHml ? 'hml' : 'prod')
        } else if (target.includes('api') || target.includes('back')) {
          report = await this.apps.checkSigaproApi()
        } else if (
          target.includes('front') ||
          target.includes('app') ||
          target.includes('web') ||
          target.includes('next')
        ) {
          report = await this.apps.checkSigaproApp()
        } else {
          report = await this.apps.checkSigaproApp()
        }

        const icon = report.status === 'UP' ? '✅' : '❌'
        let textRes = `${icon} *${report.name}*\n`
        textRes += `• Status: *${report.status}*\n`
        textRes += `• Latência: *${report.latencyMs ?? 0}ms*\n`
        textRes += `• URL: \`${report.url}\`\n`

        if (report.details?.workers) {
          textRes += `\n⚙️ *Workers em Background:*\n`
          const workers = report.details.workers as Record<
            string,
            { status: string; restarts: number }
          >
          for (const [wName, wData] of Object.entries(workers)) {
            const wIcon = wData.status === 'running' ? '•' : '⚠️'
            textRes += `  ${wIcon} \`${wName}\`: ${wData.status} (restarts: ${wData.restarts})\n`
          }
        }

        if (report.details?.memory) {
          const mem = report.details.memory as {
            heapUsedMB?: number
            heapAllocatedV8MB?: number
            heapTotalMB?: number
            rssMB?: number
          }
          const allocatedMB = mem.heapAllocatedV8MB ?? mem.heapTotalMB ?? 0
          textRes += `\n🧠 *Memória da Instância Node.js:*\n`
          textRes += `  • Heap V8 (usada / alocada): \`${mem.heapUsedMB ?? 0} MB\` / \`${allocatedMB} MB\`\n`
          textRes += `  • RSS Total: \`${mem.rssMB ?? 0} MB\`\n`
          if (report.details.uptimeSeconds) {
            const uptimeDays = Math.floor(Number(report.details.uptimeSeconds) / 86400)
            const uptimeMin = Math.floor(Number(report.details.uptimeSeconds) / 60)
            const uptimeLabel = uptimeDays >= 1 ? `${uptimeDays}d` : `${uptimeMin} min`
            textRes += `  • Uptime: \`${uptimeLabel}\`\n`
          }
        }

        if (report.recentErrors && report.recentErrors.length > 0) {
          textRes += `\n⚠️ *Últimos Logs de Erro no Loki:*\n`
          for (const err of report.recentErrors.slice(0, 3)) {
            textRes += `  - \`${err.line.slice(0, 120)}...\`\n`
          }
        }

        return this.reply(chatId, textRes, msg.message_id, threadId)
      }
      if (cmd === '/server' || cmd === '/host' || cmd === '/infra') {
        const serverStats = await this.server.getHostMetrics()
        let msgText = `🖥️ *Status do Servidor Host:*\n\n`
        msgText += `⚙️ *CPU / Carga:* ${serverStats.cpuCores} núcleos\n`
        msgText += `  • Load 1m: \`${serverStats.loadAvg['1m']}\` | 5m: \`${serverStats.loadAvg['5m']}\` | 15m: \`${serverStats.loadAvg['15m']}\`\n\n`

        msgText += `🧠 *Memória RAM:* ${serverStats.memory.usedPercent}% em uso\n`
        msgText += `  • Usada: \`${serverStats.memory.usedGB} GB\` / \`${serverStats.memory.totalGB} GB\`\n`
        msgText += `  • Livre: \`${serverStats.memory.freeGB} GB\`\n\n`

        msgText += `💾 *Disco Principal:* ${serverStats.disk.usedPercent}% em uso\n`
        msgText += `  • Usado: \`${serverStats.disk.usedGB} GB\` / \`${serverStats.disk.totalGB} GB\`\n`
        msgText += `  • Livre: \`${serverStats.disk.freeGB} GB\`\n`

        if (serverStats.inodes.total > 0) {
          const inodeIcon = serverStats.inodes.usedPercent > 80 ? '⚠️' : '🗂️'
          msgText += `${inodeIcon} *Inodes do Sistema:* ${serverStats.inodes.usedPercent}% em uso\n`
          msgText += `  • Usados: \`${serverStats.inodes.used.toLocaleString()}\` / \`${serverStats.inodes.total.toLocaleString()}\`\n`
          msgText += `  • Livres: \`${serverStats.inodes.free.toLocaleString()}\`\n`
        }

        if (serverStats.containers.length > 0) {
          msgText += `\n📦 *Top Aplicações Consumindo RAM:*\n`
          for (const c of serverStats.containers.slice(0, 7)) {
            const memText = c.memoryGB >= 1 ? `${c.memoryGB} GB` : `${c.memoryMB} MB`
            msgText += `  • \`${c.name}\`: *${memText}*\n`
          }
        }

        return this.reply(chatId, msgText, msg.message_id, threadId)
      }

      if (cmd === '/security' || cmd === '/sec' || cmd === '/audit-security') {
        const secReport = await this.security.getSecurityReport()

        const levelIcon = secReport.threatLevel === 'CRITICAL' ? '🚨' : secReport.threatLevel === 'WARNING' ? '⚠️' : '🟢'
        let msgText = `${levelIcon} *Relatório de Segurança & SecOps Host*\n\n`
        msgText += `• *Nível de Ameaça:* *${secReport.threatLevel}*\n`
        msgText += `• *Containers Varridos:* \`${secReport.containers.scannedCount}\`\n\n`

        // 1. Mineração e Supply Chain
        if (secReport.containers.threatsFound.length > 0) {
          msgText += `🚨 *Processos Maliciosos Detectados:*\n`
          for (const t of secReport.containers.threatsFound) {
            msgText += `  • \`${t.containerName}\` (PID ${t.pid}): *${t.threatType}*\n    ↳ _${t.suspiciousProcess}_\n`
          }
          msgText += `\n`
        } else {
          msgText += `⛏️ *Mineração & Supply Chain:* Nenhum processo malicioso detectado nos containers.\n\n`
        }

        // 2. Logins SSH
        msgText += `🔑 *Acessos SSH Recentes:*\n`
        if (secReport.ssh.acceptedLogins.length > 0) {
          for (const l of secReport.ssh.acceptedLogins.slice(-4)) {
            const knownIcon = l.isKnown ? '🟢' : '⚠️'
            const methodTag = l.authMethod === 'password' ? '*(SENHA)*' : '(chave)'
            msgText += `  ${knownIcon} \`${l.user}\` via \`${l.ip}\` ${methodTag} às \`${l.timestamp}\`\n`
          }
        } else {
          msgText += `  • Nenhum login recente registrado no log.\n`
        }

        // 3. Brute Force
        if (secReport.ssh.topBruteForceAttackers.length > 0) {
          msgText += `\n🚫 *Scanners & Tentativas Rejeitadas:* (${secReport.ssh.totalFailedAttempts} no buffer)\n`
          for (const att of secReport.ssh.topBruteForceAttackers.slice(0, 3)) {
            msgText += `  • IP \`${att.ip}\`: *${att.attempts}* tentativas (Alvos: \`${att.targetUsers.join(', ')}\`)\n`
          }
        }

        // 4. Sudo Commands
        if (secReport.sudo.recentCommands.length > 0) {
          msgText += `\n🛡️ *Comandos Sudo Recentes:*\n`
          for (const s of secReport.sudo.recentCommands.slice(-3)) {
            msgText += `  • \`${s.user}\`: \`${s.command}\`\n`
          }
        }

        return this.reply(chatId, msgText, msg.message_id, threadId)
      }

      if (cmd === '/health' || cmd === '/status') {
        const [report, tempoServices, lokiServices, promSummary] = await Promise.all([
          checkMonitorsHealth(),
          this.tempo.getConnectedServices(),
          this.loki.getObservedServiceNames(),
          this.prometheus.getRecentSummary('15m'),
        ])
        let msgText = `🔍 *Status da Infraestrutura de Observabilidade:*\n\n`
        for (const [name, target] of Object.entries(report.monitors)) {
          const icon = target.status === 'UP' ? '✅' : '❌'
          const latency = target.latencyMs !== undefined ? `(${target.latencyMs}ms)` : ''
          const errorMsg = target.error ? `\n   ↳ _${target.error}_` : ''
          msgText += `${icon} *${name.toUpperCase()}*: ${target.status} ${latency}${errorMsg}\n`
        }
        msgText += `\n📡 *SDKs / OTel Coletando:*\n`
        msgText += `• *Tempo (Traces)*: ${tempoServices.available ? tempoServices.services.join(', ') || 'nenhum' : 'indisponível'}\n`
        msgText += `• *Prometheus (Métricas)*: ${promSummary.prometheusAvailable ? promSummary.connectedServices.join(', ') || 'nenhum' : 'indisponível'}\n`
        msgText += `• *Loki (Logs)*: ${lokiServices.join(', ') || 'nenhum'}\n`
        return this.reply(chatId, msgText, msg.message_id, threadId)
      }

      if (cmd === '/digest') {
        await this.reply(
          chatId,
          '⏳ Coletando métricas e gerando Daily Digest com o AI Gateway...',
          msg.message_id,
          threadId,
        )
        const res = await this.dailyDigest.execute()
        if (!res.success) {
          return this.reply(
            chatId,
            `❌ Erro ao gerar digest: ${res.error}`,
            msg.message_id,
            threadId,
          )
        }
        return
      }

      if (cmd === '/seo' || cmd === '/gsc') {
        const filterTerm = query
          ? query.toLowerCase().replace('https://', '').replace('http://', '').replace(/\/$/, '')
          : ''
        const waitingMsg = filterTerm
          ? `🔍 Consultando telemetria orgânica no Google Search Console para *${filterTerm}*...`
          : '🔍 Consultando telemetria orgânica no Google Search Console...'

        await this.reply(chatId, waitingMsg, msg.message_id, threadId)

        try {
          const stats = await this.searchConsole.getPortfolioSummary(30)
          const matchingSites = filterTerm
            ? stats.sites.filter(
                s =>
                  s.cleanName.toLowerCase().includes(filterTerm) ||
                  s.siteUrl.toLowerCase().includes(filterTerm),
              )
            : stats.sites

          if (filterTerm && matchingSites.length === 0) {
            const available = stats.sites.map(s => `• \`${s.cleanName}\``).join('\n')
            return this.reply(
              chatId,
              `❌ Nenhum domínio encontrado com o filtro *"${query}"*.\n\n🌐 *Domínios monitorados (${stats.summary.totalSites}):*\n${available}\n\n💡 _Dica: use /seo sem argumentos para o resumo geral de todos os sites._`,
              msg.message_id,
              threadId,
            )
          }

          // Visualização detalhada de um único domínio
          if (filterTerm && matchingSites.length === 1) {
            const s = matchingSites[0]
            let msgText = `📈 *Google Search Console — ${s.cleanName}*\n`
            msgText += `_Últimos ${stats.periodDays} dias_\n\n`
            msgText += `📊 *Métricas:*\n`
            msgText += `• Impressões: *${s.impressions}*\n`
            msgText += `• Cliques: *${s.clicks}*\n`
            msgText += `• CTR Médio: *${s.ctr}%*\n`
            msgText += `• Posição Média: *#${s.avgPosition}*\n\n`

            if (s.topQueries && s.topQueries.length > 0) {
              msgText += `🔍 *Principais Termos de Busca:*\n`
              for (const q of s.topQueries) {
                msgText += `• _"${q.query}"_\n`
                msgText += `   ↳ ${q.impressions} imp | ${q.clicks} clicks | CTR: ${q.ctr}% | pos: #${q.position}\n`
              }
            } else {
              msgText += `ℹ️ _Nenhuma query registrada para este domínio nos últimos ${stats.periodDays} dias._\n`
            }

            if (s.error) {
              msgText += `\n⚠️ _Aviso: ${s.error}_\n`
            }

            return this.reply(chatId, msgText, msg.message_id, threadId)
          }

          // Visualização de portfólio consolidado (ou múltiplos domínios correspondentes)
          let msgText = `📈 *Google Search Console — Últimos ${stats.periodDays} dias*\n\n`
          msgText += `🌐 *Visão Geral:*\n`
          msgText += `• Domínios Monitorados: *${stats.summary.totalSites}*\n`
          msgText += `• Total de Impressões: *${stats.summary.totalImpressions}*\n`
          msgText += `• Total de Cliques: *${stats.summary.totalClicks}*\n`
          msgText += `• CTR Médio: *${stats.summary.overallCtr}%*\n\n`

          msgText += `📊 *Por Domínio:*\n`
          for (const s of matchingSites) {
            msgText += `• *${s.cleanName}* (${s.impressions} imp | ${s.clicks} clicks | pos: #${s.avgPosition})\n`
            if (s.topQueries && s.topQueries.length > 0) {
              for (const q of s.topQueries.slice(0, 3)) {
                msgText += `   ↳ _"${q.query}"_: ${q.impressions} imp (pos: #${q.position})\n`
              }
            }
          }

          return this.reply(chatId, msgText, msg.message_id, threadId)
        } catch (err: unknown) {
          const errorMsg = err instanceof Error ? err.message : String(err)
          return this.reply(
            chatId,
            `❌ Erro ao consultar Search Console: ${errorMsg}`,
            msg.message_id,
            threadId,
          )
        }
      }

      if (cmd === '/pagespeed' || cmd === '/psi') {
        const parts = query ? query.split(/\s+/) : []
        const hasDesktop = parts.some(p => p.toLowerCase() === 'desktop')
        const strategy: 'mobile' | 'desktop' = hasDesktop ? 'desktop' : 'mobile'
        const rawTarget = parts
          .filter(p => p.toLowerCase() !== 'desktop' && p.toLowerCase() !== 'mobile')
          .join(' ')
          .trim()

        // 1. Sem alvo: visão consolidada do portfólio (com cache)
        if (!rawTarget) {
          await this.reply(
            chatId,
            '⚡ Carregando visão consolidada do PageSpeed para o portfólio...',
            msg.message_id,
            threadId,
          )

          try {
            const summary = await this.pageSpeed.getPortfolioPageSpeedSummary()
            const badge = (s: number) => (s >= 90 ? '🟢' : s >= 50 ? '🟡' : '🔴')

            let msgText = `⚡ *Google PageSpeed Insights — Portfólio*\n`
            msgText += `_Estratégia: Mobile (Lighthouse)${summary.fromCache ? ' | Cache' : ''}_\n\n`
            msgText += `🌐 *Médias do Portfólio:*\n`
            msgText += `• Performance: ${badge(summary.averageScores.performance)} *${summary.averageScores.performance}/100*\n`
            msgText += `• Acessibilidade: ${badge(summary.averageScores.accessibility)} *${summary.averageScores.accessibility}/100*\n`
            msgText += `• Melhores Práticas: ${badge(summary.averageScores.bestPractices)} *${summary.averageScores.bestPractices}/100*\n`
            msgText += `• SEO: ${badge(summary.averageScores.seo)} *${summary.averageScores.seo}/100*\n\n`

            msgText += `📊 *Por Domínio:*\n`
            for (const s of summary.sites) {
              msgText += `• *${s.cleanName}*: Perf ${badge(s.scores.performance)} *${s.scores.performance}* | A11y ${badge(s.scores.accessibility)} *${s.scores.accessibility}* | SEO ${badge(s.scores.seo)} *${s.scores.seo}*\n`
              msgText += `   ↳ _LCP_: ${s.metrics.lcp} | _CLS_: ${s.metrics.cls} | _FCP_: ${s.metrics.fcp}\n`
            }

            msgText += `\n💡 _Dica: use /pagespeed <url> [desktop] para auditoria profunda de qualquer página._`

            return this.reply(chatId, msgText, msg.message_id, threadId)
          } catch (err: unknown) {
            const errorMsg = err instanceof Error ? err.message : String(err)
            return this.reply(
              chatId,
              `❌ Erro ao consultar resumo do PageSpeed: ${errorMsg}`,
              msg.message_id,
              threadId,
            )
          }
        }

        // 2. Alvo especificado: resolução de alias ou URL direta
        const aliasMap: Record<string, string> = {
          ofertyza: 'https://ofertyza.com.br',
          ofertas: 'https://ofertyza.com.br',
          envolvati: 'https://envolvati.com',
          sigapro: 'https://sigapro.com',
          wjunior: 'https://wjunior.dev.br',
        }
        const resolved = aliasMap[rawTarget.toLowerCase()] || rawTarget
        const normalizedTarget = resolved.startsWith('http') ? resolved : `https://${resolved}`

        await this.reply(
          chatId,
          `⚡ Executando auditoria Lighthouse (${strategy}) para *${normalizedTarget}* (aguarde ~10s)...`,
          msg.message_id,
          threadId,
        )

        try {
          const audit = await this.pageSpeed.auditSite(normalizedTarget, strategy)
          if (audit.error) {
            return this.reply(
              chatId,
              `❌ Erro na auditoria do PageSpeed: ${audit.error}`,
              msg.message_id,
              threadId,
            )
          }

          const badge = (s: number) => (s >= 90 ? '🟢' : s >= 50 ? '🟡' : '🔴')
          let msgText = `⚡ *Google PageSpeed Insights — ${audit.cleanName}*\n`
          msgText += `_Estratégia: ${strategy === 'desktop' ? 'Desktop' : 'Mobile'} (Lighthouse)_\n\n`
          msgText += `📊 *Scores Lighthouse:*\n`
          msgText += `• Performance: ${badge(audit.scores.performance)} *${audit.scores.performance}/100*\n`
          msgText += `• Acessibilidade: ${badge(audit.scores.accessibility)} *${audit.scores.accessibility}/100*\n`
          msgText += `• Melhores Práticas: ${badge(audit.scores.bestPractices)} *${audit.scores.bestPractices}/100*\n`
          msgText += `• SEO: ${badge(audit.scores.seo)} *${audit.scores.seo}/100*\n\n`

          msgText += `⏱️ *Core Web Vitals & Métricas:*\n`
          msgText += `• *LCP (Maior Conteúdo)*: ${audit.metrics.lcp}\n`
          msgText += `• *FCP (Primeiro Conteúdo)*: ${audit.metrics.fcp}\n`
          msgText += `• *CLS (Estabilidade Visual)*: ${audit.metrics.cls}\n`
          msgText += `• *TBT (Bloqueio de Thread)*: ${audit.metrics.tbt}\n`
          msgText += `• *Peso da Página*: ${audit.metrics.totalByteWeight}\n`

          return this.reply(chatId, msgText, msg.message_id, threadId)
        } catch (err: unknown) {
          const errorMsg = err instanceof Error ? err.message : String(err)
          return this.reply(
            chatId,
            `❌ Erro ao executar PageSpeed: ${errorMsg}`,
            msg.message_id,
            threadId,
          )
        }
      }

      if (cmd === '/trace') {
        if (!query) {
          return this.reply(
            chatId,
            '⚠️ Informe o Trace ID. Exemplo: `/trace 4bf92f3577b34da6a3ce929d0e0e4736`',
            msg.message_id,
            threadId,
          )
        }
        await this.reply(
          chatId,
          `⏳ Puxando spans do trace \`${query}\` no Tempo...`,
          msg.message_id,
          threadId,
        )
        await this.incidentRCA.execute({
          alertName: 'Investigação Interativa via Telegram',
          traceId: query,
        })
        return
      }

      if (cmd === '/snapshot' || cmd === '/sre') {
        await this.sendTyping(chatId, threadId)
        const userPrompt =
          query || 'Faça um snapshot geral de erros e lentidões dos últimos 15 minutos.'

        console.log(`[TelegramListener] Running snapshot analysis for: "${userPrompt}"`)

        const [metrics, errors, appReports] = await Promise.all([
          this.prometheus.getRecentSummary(),
          this.loki.getRecentErrors(10),
          this.apps.getAllApps(),
        ])

        console.log('[TelegramListener] Data collected. Querying AI Gateway...')
        const answer = await this.ai.analyzeSnapshot(userPrompt, metrics, errors, appReports)
        console.log('[TelegramListener] AI answer received. Sending reply...')
        return this.reply(chatId, answer, msg.message_id, threadId)
      }
    } catch (cmdErr: unknown) {
      console.error('[TelegramListener] Command error:', cmdErr)
      const errMessage = cmdErr instanceof Error ? cmdErr.message : String(cmdErr)
      await this.reply(
        chatId,
        `❌ Erro ao processar comando: ${errMessage}`,
        msg.message_id,
        threadId,
      )
    }
  }
}
