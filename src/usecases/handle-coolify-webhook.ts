import { env } from 'config/env'
import { AIGatewayClient } from 'ai/gateway'
import { TelegramNotifier } from 'notifiers/telegram'
import { DeploymentsCollector, type DeploymentEvent } from 'collectors/deployments'
import { extractCleanBuildLogs } from 'utils/build-log-extractor'

export interface CoolifyWebhookPayload {
  event: string
  application_name?: string
  application_uuid?: string
  deployment_uuid?: string
  environment?: string
  deployment_url?: string
  fqdn?: string
  server_name?: string
  message?: string
  success?: boolean
  logs?: string
  commit?: string
  commit_message?: string
  commit_author?: string
  repository?: string
  pull_request_number?: number
  run_url?: string
}

export class HandleCoolifyWebhookUseCase {
  private static readonly processedDeployments = new Map<string, number>()

  constructor(
    private readonly ai = new AIGatewayClient(),
    private readonly telegram = new TelegramNotifier(),
    private readonly deployments = DeploymentsCollector.getInstance(),
  ) {}
  async execute(dto: CoolifyWebhookPayload): Promise<{ success: boolean; message: string }> {
    // Deduplicação contra retries concorrentes do Coolify quando a requisição demora
    if (dto.deployment_uuid) {
      const now = Date.now()
      for (const [uuid, ts] of HandleCoolifyWebhookUseCase.processedDeployments.entries()) {
        if (now - ts > 15 * 60 * 1000) {
          HandleCoolifyWebhookUseCase.processedDeployments.delete(uuid)
        }
      }

      const lastSeen = HandleCoolifyWebhookUseCase.processedDeployments.get(dto.deployment_uuid)
      if (lastSeen && now - lastSeen < 10 * 60 * 1000) {
        console.log(
          `[CoolifyWebhook] Webhook duplicado detectado para deployment ${dto.deployment_uuid} (recebido há ${(now - lastSeen) / 1000}s). Ignorando para economizar tokens.`,
        )
        return { success: true, message: 'Duplicate deployment webhook ignored' }
      }
      HandleCoolifyWebhookUseCase.processedDeployments.set(dto.deployment_uuid, now)
    }
    // Busca detalhes completos na API do Coolify caso deployment_uuid esteja presente
    let durationStr: string | null = null
    if (dto.deployment_uuid && env.COOLIFY_API_TOKEN) {
      const details = await this.fetchCoolifyDeploymentDetails(dto.deployment_uuid)
      if (details) {
        if (!dto.commit && details.commit) dto.commit = details.commit
        if (!dto.commit_message && details.commit_message)
          dto.commit_message = details.commit_message
        if (!dto.commit_author && details.commit_author) dto.commit_author = details.commit_author
        if (!dto.deployment_url && details.deployment_url)
          dto.deployment_url = details.deployment_url
        if (!dto.application_name && details.application_name)
          dto.application_name = details.application_name
        if (!dto.logs && details.logs) dto.logs = details.logs
        if (details.created_at && details.finished_at) {
          const diffMs =
            new Date(details.finished_at).getTime() - new Date(details.created_at).getTime()
          if (diffMs > 0) {
            const secs = Math.round(diffMs / 1000)
            durationStr = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`
          }
        }
      }
    }

    if (dto.event === 'test') {
      await this.telegram.sendMessage(
        `✅ *[COOLIFY WEBHOOK] Teste de Conexão Recebido!*\n\nO *SigaPro SRE Agent* está conectado via rede interna Docker (\`http://sre-agent:3030/webhooks/coolify\`) e pronto para monitorar deploys e falhas de build.`,
        { threadId: env.TELEGRAM_RELEASES_THREAD_ID },
      )
      return { success: true, message: 'Test notification received and sent to Telegram' }
    }

    const isSuccess = dto.event === 'deployment_success'
    const isFailure =
      dto.event === 'deployment_failed' || (dto.success === false && dto.event?.includes('fail'))
    const appName = dto.application_name || 'Aplicação'
    const envName = dto.environment || 'production'
    const commit = dto.commit ? dto.commit.slice(0, 7) : undefined
    const author = dto.commit_author || this.extractAuthor(dto.commit_message)

    // Deduplicação inteligente por aplicação + commit + evento (evita triggers duplos GitHub + manual)
    const dedupeKey = `${appName}:${commit || dto.deployment_uuid || 'unknown'}:${isSuccess ? 'success' : isFailure ? 'failure' : dto.event}`
    const lastSeenDedupe = HandleCoolifyWebhookUseCase.processedDeployments.get(dedupeKey)
    if (lastSeenDedupe && Date.now() - lastSeenDedupe < 5 * 60 * 1000) {
      console.log(
        `[CoolifyWebhook] Notificação duplicada para ${appName} (commit ${commit}, evento ${dto.event}) ignorada (enviada há ${(Date.now() - lastSeenDedupe) / 1000}s).`,
      )
      return { success: true, message: 'Duplicate deployment notification ignored' }
    }
    HandleCoolifyWebhookUseCase.processedDeployments.set(dedupeKey, Date.now())
    if (isFailure) {
      console.log(`[CoolifyWebhook] Processing build failure for ${appName} (${envName})...`)
      const rawLogs = dto.logs || ''

      const cleanLogs = extractCleanBuildLogs(rawLogs || dto.message || '')

      const triage = await this.ai.triageBuildFailure({
        application: appName,
        environment: envName,
        commit,
        author,
        logs: cleanLogs || 'Nenhum log detalhado disponível.',
      })

      const event: DeploymentEvent = {
        id: dto.deployment_uuid || String(Date.now()),
        application: appName,
        environment: envName,
        commit,
        commitMessage: dto.commit_message,
        author,
        status: 'FAILED',
        timestamp: new Date().toISOString(),
        triage: {
          summary: triage.summary,
          rootCause: triage.rootCause,
          culpritFiles: triage.culpritFiles,
          harnessPrompt: triage.harnessPrompt,
        },
      }
      this.deployments.recordDeployment(event)

      const prInfo = this.extractPullRequest(dto, appName)
      if (!dto.repository && prInfo.repo) dto.repository = prInfo.repo
      if (!dto.pull_request_number && prInfo.pullNumber) dto.pull_request_number = prInfo.pullNumber

      let text = `🔴 *[RELEASE] Falha no Deploy / Build*\n\n`
      text += `📦 *Aplicação:* \`${appName}\` (${envName})\n`
      if (author) text += `👤 *Autor:* ${author}\n`
      if (durationStr) text += `⏱️ *Duração:* ${durationStr}\n`
      if (commit) text += `🔖 *Commit:* \`${commit}\`\n`
      if (prInfo.pullNumber && prInfo.prUrl) {
        text += `🔀 *Pull Request:* [#${prInfo.pullNumber}](${prInfo.prUrl})\n`
      } else if (dto.commit_message) {
        const firstLine = dto.commit_message.trim().split('\n')[0]
        text += `\n📝 *Mensagem:* \`${firstLine}\`\n`
      }
      if (cleanLogs) {
        text += `\n⚠️ *Logs Relevantes do Build:*\n\`\`\`log\n${cleanLogs.slice(-1200)}\n\`\`\`\n`
      }

      text += `\n🔍 *Diagnóstico da IA:*\n`
      text += `• *Problema:* ${triage.summary}\n`
      text += `• *Causa:* ${triage.rootCause}\n`
      if (triage.culpritFiles.length > 0) {
        text += `• *Culpados:* ${triage.culpritFiles.map(f => `\`${f}\``).join(', ')}\n`
      }

      text += `\n🤖 *Copie para o seu Harness / Agente Local:*\n`
      text += `\`\`\`markdown\n${triage.harnessPrompt}\n\`\`\`\n`

      if (dto.repository && dto.pull_request_number) {
        await this.syncPullRequestPreviewComment(dto)
      }
      const failButtons: Array<Array<{ text: string; url: string }>> = []
      const failRow: Array<{ text: string; url: string }> = []
      if (prInfo.pullNumber && prInfo.prUrl) {
        failRow.push({ text: `🔀 Abrir PR #${prInfo.pullNumber}`, url: prInfo.prUrl })
      }
      if (dto.deployment_url) {
        failRow.push({ text: '🛠️ Ver no Coolify', url: dto.deployment_url })
      }
      if (failRow.length > 0) failButtons.push(failRow)

      await this.telegram.sendMessage(text, {
        threadId: env.TELEGRAM_RELEASES_THREAD_ID,
        buttons: failButtons.length > 0 ? failButtons : undefined,
      })
      return { success: true, message: 'Failure triaged and sent to releases topic' }
    }

    if (isSuccess) {
      console.log(`[CoolifyWebhook] Processing deploy success for ${appName} (${envName})...`)
      const event: DeploymentEvent = {
        id: dto.deployment_uuid || String(Date.now()),
        application: appName,
        environment: envName,
        commit,
        commitMessage: dto.commit_message,
        author,
        status: 'SUCCESS',
        timestamp: new Date().toISOString(),
      }
      this.deployments.recordDeployment(event)

      const prInfo = this.extractPullRequest(dto, appName)
      if (!dto.repository && prInfo.repo) dto.repository = prInfo.repo
      if (!dto.pull_request_number && prInfo.pullNumber) dto.pull_request_number = prInfo.pullNumber

      let text = `🚀 *[RELEASE] Deploy Concluído com Sucesso!*\n\n`
      text += `📦 *Aplicação:* \`${appName}\` (${envName})\n`
      if (author) text += `👤 *Autor:* ${author}\n`
      if (durationStr) text += `⏱️ *Duração:* ${durationStr}\n`
      if (commit) text += `🔖 *Commit:* \`${commit}\`\n`
      if (prInfo.pullNumber && prInfo.prUrl) {
        text += `🔀 *Pull Request:* [#${prInfo.pullNumber}](${prInfo.prUrl})\n`
      } else if (dto.commit_message) {
        const firstLine = dto.commit_message.trim().split('\n')[0]
        text += `\n📝 *Mensagem:* \`${firstLine}\`\n`
      }
      if (dto.fqdn) {
        const url = dto.fqdn.startsWith('http') ? dto.fqdn : `https://${dto.fqdn}`
        text += `🔗 *URL:* [${url}](${url})\n`
      }
      const successButtons: Array<Array<{ text: string; url: string }>> = []
      const successRow: Array<{ text: string; url: string }> = []
      if (dto.fqdn) {
        const url = dto.fqdn.startsWith('http') ? dto.fqdn : `https://${dto.fqdn}`
        successRow.push({ text: '🌐 Abrir Aplicação', url })
      }
      if (prInfo.pullNumber && prInfo.prUrl) {
        successRow.push({ text: `🔀 Ver PR #${prInfo.pullNumber}`, url: prInfo.prUrl })
      }
      if (dto.deployment_url) {
        successRow.push({ text: '🛠️ Ver no Coolify', url: dto.deployment_url })
      }
      if (successRow.length > 0) successButtons.push(successRow)

      await this.telegram.sendMessage(text, {
        threadId: env.TELEGRAM_RELEASES_THREAD_ID,
        buttons: successButtons.length > 0 ? successButtons : undefined,
      })
      return { success: true, message: 'Success recorded and sent to releases topic' }
    }

    return { success: true, message: 'Event ignored or unhandled' }
  }

  private extractAuthor(commitMessage?: string): string {
    if (!commitMessage) return 'wjunior'
    const prMatch = commitMessage.match(/from\s+([^/\s]+)\//i)
    if (prMatch && prMatch[1]) return prMatch[1]
    const authorMatch = commitMessage.match(/author:\s*([^<\n]+)/i)
    if (authorMatch && authorMatch[1]) return authorMatch[1].trim()
    return 'wjunior'
  }
  private extractPullRequest(
    dto: CoolifyWebhookPayload,
    appName: string,
  ): { pullNumber?: number; repo: string; prUrl?: string } {
    let repo = dto.repository
    if (!repo) {
      const lower = appName.toLowerCase()
      if (lower.includes('api')) {
        repo = 'envolvati/sigapro-api'
      } else if (lower.includes('payments')) {
        repo = 'envolvati/envolvati-payments-gateway'
      } else {
        repo = 'envolvati/sigapro'
      }
    }

    let pullNumber = dto.pull_request_number
    if (!pullNumber && dto.commit_message) {
      const prMatch =
        dto.commit_message.match(/Merge pull request #(\d+)/i) ||
        dto.commit_message.match(/pull request #(\d+)/i) ||
        dto.commit_message.match(/\(#(\d+)\)/) ||
        dto.commit_message.match(/#(\d+)/)
      if (prMatch && prMatch[1]) {
        pullNumber = parseInt(prMatch[1], 10)
      }
    }

    const prUrl = pullNumber && repo ? `https://github.com/${repo}/pull/${pullNumber}` : undefined
    return { pullNumber, repo, prUrl }
  }

  private async fetchCoolifyDeploymentDetails(deploymentUuid: string): Promise<{
    logs?: string
    commit?: string
    commit_message?: string
    commit_author?: string
    created_at?: string
    finished_at?: string
    deployment_url?: string
    application_name?: string
  } | null> {
    try {
      const url = `${env.COOLIFY_API_URL.replace(/\/$/, '')}/deployments/${deploymentUuid}`
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${env.COOLIFY_API_TOKEN}`,
          Accept: 'application/json',
        },
      })
      if (!res.ok) return null
      return (await res.json()) as {
        logs?: string
        commit?: string
        commit_message?: string
        commit_author?: string
        created_at?: string
        finished_at?: string
        deployment_url?: string
        application_name?: string
      }
    } catch {
      return null
    }
  }

  private async syncPullRequestPreviewComment(dto: CoolifyWebhookPayload): Promise<void> {
    if (!env.GITHUB_TOKEN || !dto.repository || !dto.pull_request_number) return

    const repo = dto.repository
    const prNumber = dto.pull_request_number
    const commit = dto.commit ? dto.commit.slice(0, 7) : 'HEAD'
    const previewUrl = dto.fqdn || dto.deployment_url || 'https://envolvati.com'
    const runUrl = dto.run_url || `https://github.com/${repo}/actions`
    const isSuccess = dto.event === 'deployment_success' || dto.success === true
    const statusText = isSuccess
      ? 'Build: Success ✅<br/>Deployment: Success ✅'
      : 'Build: Failed ❌<br/>Deployment: Failed ❌'
    const now = new Date().toISOString()
    const marker = '<!-- CLOUDFLARE_PREVIEW_TABLE -->'

    const newRow = `    <tr>
      <td>${statusText}<br/><a href="${runUrl}">View logs ↗</a></td>
      <td><a href="${previewUrl}">${previewUrl}</a></td>
      <td><code>${commit}</code></td>
      <td>${now}</td>
      <td><a href="${runUrl}">View run details ↗</a></td>
    </tr>`

    try {
      const listUrl = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments`
      const res = await fetch(listUrl, {
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'sigapro-sre-agent',
        },
      })

      if (!res.ok) return
      const comments = (await res.json()) as Array<{ id: number; body?: string }>
      const existing = comments.find(c => typeof c.body === 'string' && c.body.includes(marker))

      if (existing) {
        let updatedBody = existing.body || ''
        if (updatedBody.includes('<tbody>')) {
          updatedBody = updatedBody.replace('<tbody>', `<tbody>\n${newRow}`)
        } else {
          updatedBody += `\n${newRow}`
        }
        updatedBody = updatedBody.replace(
          /### Preview URL:[^\n]+/,
          `### Preview URL: ${previewUrl} (commit ${commit})`,
        )

        await fetch(`https://api.github.com/repos/${repo}/issues/comments/${existing.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'sigapro-sre-agent',
          },
          body: JSON.stringify({ body: updatedBody }),
        })
      } else {
        const body = `## 🚀 Deploying Preview to Cloudflare 🚀
${marker}
### Preview URL: ${previewUrl} (commit ${commit})
###### This URL reflects your latest Preview deployment managed by SRE Agent

<!-- Preview Deployments -->
### Preview Deployments by commit

<table>
  <thead>
    <tr>
      <th align="left">Status</th>
      <th align="left">Deployment URL</th>
      <th align="left">Commit</th>
      <th align="left">Updated (UTC)</th>
      <th align="left">See this deployment's details</th>
    </tr>
  </thead>
  <tbody>
${newRow}
  </tbody>
</table>`

        await fetch(`https://api.github.com/repos/${repo}/issues/${prNumber}/comments`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'sigapro-sre-agent',
          },
          body: JSON.stringify({ body }),
        })
      }
    } catch (err: unknown) {
      console.warn('[CoolifyWebhook] Failed to sync GitHub PR preview comment:', err)
    }
  }
}
