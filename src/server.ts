import crypto from 'node:crypto'
import Fastify from 'fastify'
import { env } from 'config/env'
import { checkMonitorsHealth } from 'collectors/probe'
import { DailyDigestUseCase } from 'usecases/daily-digest'
import { IncidentRCAUseCase } from 'usecases/incident-rca'
import {
  HandleCoolifyWebhookUseCase,
  type CoolifyWebhookPayload,
} from 'usecases/handle-coolify-webhook'
import { AuditPullRequestUseCase } from 'usecases/audit-pull-request'
import { DeploymentsCollector } from 'collectors/deployments'
import { TelegramListener } from './listeners/telegram.listener'
import { AIGatewayClient, type PRAuditInput } from './ai/gateway'
import { TelegramNotifier } from './notifiers/telegram'
import { SearchConsoleCollector } from 'collectors/search-console'
import { PageSpeedCollector } from 'collectors/pagespeed'
import { extractCleanBuildLogs } from 'utils/build-log-extractor'
import { HostHealthWatcher } from './watchers/host-health.watcher'
import { SecurityWatcher } from './watchers/security.watcher'
const app = Fastify({ logger: true })

const dailyDigest = new DailyDigestUseCase()
const incidentRCA = new IncidentRCAUseCase()
const coolifyWebhook = new HandleCoolifyWebhookUseCase()
const auditPullRequest = new AuditPullRequestUseCase()
const telegramListener = new TelegramListener()
const aiGateway = new AIGatewayClient()
const telegramNotifier = new TelegramNotifier()
const searchConsole = SearchConsoleCollector.getInstance()
const pageSpeed = PageSpeedCollector.getInstance()
const hostHealthWatcher = new HostHealthWatcher()
const securityWatcher = new SecurityWatcher()
// Healthcheck com probe ativo em todos os monitores
app.get('/health', async (_req, reply) => {
  const report = await checkMonitorsHealth()
  const statusCode = report.status === 'DOWN' ? 503 : 200
  return reply.status(statusCode).send({
    service: 'sigapro-sre-agent',
    ...report,
  })
})

// Trigger manual do Daily Digest
app.post('/triggers/daily-digest', async (_req, reply) => {
  const result = await dailyDigest.execute()
  return reply.status(result.success ? 200 : 500).send(result)
})

// Webhook para alertas do Grafana Alerting / GlitchTip
app.post('/webhooks/grafana', async (req, reply) => {
  const body = req.body as Record<string, unknown> | null
  const title = typeof body?.title === 'string' ? body.title : 'Alerta Grafana'
  const state = typeof body?.state === 'string' ? body.state : 'alerting'

  if (state === 'ok') {
    app.log.info({ title }, 'Alerta normalizado')
    return reply.status(200).send({ status: 'ignored_ok' })
  }

  // Suprime alertas transitórios de DatasourceError gerados durante deploys se os monitores voltarem UP
  if (title.includes('DatasourceError') || title.includes('DatasourceNoData')) {
    await new Promise((r) => setTimeout(r, 5000))
    const health = await checkMonitorsHealth()
    if (health.status === 'UP') {
      app.log.info({ title }, '[Grafana Webhook] Alerta transitório de Datasource suprimido (serviços recuperados após deploy).')
      return reply.status(200).send({ status: 'suppressed_transient_datasource_error' })
    }
  }

  let traceId: string | undefined
  if (
    body?.commonLabels &&
    typeof body.commonLabels === 'object' &&
    'trace_id' in body.commonLabels
  ) {
    traceId = String(body.commonLabels.trace_id)
  }

  const result = await incidentRCA.execute({
    alertName: title,
    traceId,
    summary: typeof body?.message === 'string' ? body.message : undefined,
  })

  return reply.status(200).send(result)
})

// Webhook para alertas proativos de crash vindos do GlitchTip
app.post('/webhooks/glitchtip', async (req, reply) => {
  try {
    const body = req.body as Record<string, unknown> | null
    app.log.info({ body }, '[GlitchTip Webhook] Recebido alerta de crash')

    interface SlackAttachmentField {
      title?: string
      value?: string
      short?: boolean
    }
    interface SlackAttachment {
      title?: string
      title_link?: string
      text?: string
      fields?: SlackAttachmentField[]
    }

    const attachments = body?.attachments as SlackAttachment[] | undefined
    const firstAttachment = attachments?.[0]

    // Extrai projeto dos fields do attachment (formato Slack do GlitchTip)
    const attachmentProject = firstAttachment?.fields?.find(
      f => f.title?.toLowerCase() === 'project',
    )?.value

    const project =
      typeof body?.project_name === 'string'
        ? body.project_name
        : typeof (body?.project as Record<string, unknown>)?.name === 'string'
          ? String((body?.project as Record<string, unknown>).name)
          : (attachmentProject ?? 'SigaPro')

    const issue = body?.issue as Record<string, unknown> | undefined
    const event = body?.event as Record<string, unknown> | undefined

    const title =
      typeof firstAttachment?.title === 'string'
        ? firstAttachment.title
        : typeof issue?.title === 'string'
          ? issue.title
          : typeof event?.title === 'string'
            ? event.title
            : typeof body?.text === 'string'
              ? body.text
              : 'Exceção não tratada capturada pelo GlitchTip'

    const culprit =
      typeof firstAttachment?.text === 'string'
        ? firstAttachment.text
        : typeof issue?.culprit === 'string'
          ? issue.culprit
          : typeof event?.culprit === 'string'
            ? event.culprit
            : undefined

    const link = firstAttachment?.title_link
    const level = typeof event?.level === 'string' ? event.level : 'error'

    let stack: string | undefined
    const excValues = (event?.exception as Record<string, unknown>)?.values as
      Array<Record<string, unknown>> | undefined
    if (excValues && excValues.length > 0) {
      const frames = (excValues[0]?.stacktrace as Record<string, unknown>)?.frames as
        Array<Record<string, unknown>> | undefined
      if (frames && frames.length > 0) {
        stack = frames
          .slice(-5)
          .map(
            f =>
              `  at ${f.function || 'anonymous'} (${f.filename || 'unknown'}:${f.lineno || '0'})`,
          )
          .join('\n')
      }
    }

    const rca = await aiGateway.analyzeCrash({
      project,
      title,
      culprit,
      stack,
      level,
    })

    let alertMessage = `🚨 *[Crash Proativo Detectado]*\n*Aplicação:* \`${project}\`\n*Erro:* ${title}\n`
    if (culprit) alertMessage += `*Local:* \`${culprit}\`\n`
    if (link) alertMessage += `*Issue GlitchTip:* [Ver detalhes da Issue](${link})\n`
    alertMessage += `\n${rca}`
    await telegramNotifier.sendMessage(alertMessage)

    return reply.status(200).send({ success: true, delivered: true })
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    app.log.error({ err }, '[GlitchTip Webhook] Erro ao processar crash')
    return reply.status(500).send({ success: false, error: errorMsg })
  }
})

// Análise sob demanda de um Trace específico
app.post('/analyze/trace/:traceId', async (req, reply) => {
  const { traceId } = req.params as { traceId: string }
  const result = await incidentRCA.execute({
    alertName: 'Análise Manual Solicitada via API',
    traceId,
  })
  return reply.status(result.success ? 200 : 500).send(result)
})

// Webhook de CI/CD para eventos de deploy do Coolify
app.post('/webhooks/coolify', async (req, reply) => {
  try {
    // Validação de token de segurança se COOLIFY_WEBHOOK_TOKEN estiver configurado
    if (env.COOLIFY_WEBHOOK_TOKEN) {
      const query = (req.query as Record<string, string | undefined>) || {}
      const queryToken = query.token
      const headerToken = req.headers['x-coolify-token'] as string | undefined
      const authHeader = req.headers['authorization'] as string | undefined
      const bearerToken = authHeader?.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : authHeader

      const receivedToken = queryToken || headerToken || bearerToken

      if (!receivedToken) {
        app.log.warn('[Coolify Webhook] Requisição rejeitada: token ausente')
        return reply.status(401).send({ error: 'Unauthorized: missing webhook token' })
      }

      const expectedBuf = Buffer.from(env.COOLIFY_WEBHOOK_TOKEN, 'utf-8')
      const receivedBuf = Buffer.from(receivedToken, 'utf-8')

      if (
        expectedBuf.length !== receivedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, receivedBuf)
      ) {
        app.log.warn('[Coolify Webhook] Requisição rejeitada: token inválido')
        return reply.status(401).send({ error: 'Unauthorized: invalid webhook token' })
      }
    }

    const body = req.body as CoolifyWebhookPayload
    app.log.info({ event: body?.event, app: body?.application_name }, '[Coolify Webhook] Recebido')
    const result = await coolifyWebhook.execute(body)
    return reply.status(200).send(result)
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    app.log.error(err, '[Coolify Webhook] Falha ao processar')
    return reply.status(500).send({ success: false, error: errorMsg })
  }
})

// Endpoint para triagem sob demanda de falhas de build com geração de prompt para o Harness
app.post('/analyze/build-failure', async (req, reply) => {
  try {
    const body = req.body as {
      application: string
      environment?: string
      commit?: string
      author?: string
      branch?: string
      logs: string
    }

    if (!body?.logs) {
      return reply.status(400).send({ error: 'Campo "logs" é obrigatório.' })
    }

    const cleanLogs = extractCleanBuildLogs(body.logs)
    const triage = await aiGateway.triageBuildFailure({
      application: body.application || 'App',
      environment: body.environment || 'staging',
      commit: body.commit,
      author: body.author,
      branch: body.branch,
      logs: cleanLogs,
    })
    DeploymentsCollector.getInstance().recordDeployment({
      id: String(Date.now()),
      application: body.application || 'App',
      environment: body.environment || 'staging',
      commit: body.commit,
      author: body.author,
      branch: body.branch,
      status: 'FAILED',
      timestamp: new Date().toISOString(),
      triage: {
        summary: triage.summary,
        rootCause: triage.rootCause,
        culpritFiles: triage.culpritFiles,
        harnessPrompt: triage.harnessPrompt,
      },
    })

    return reply.status(200).send({
      ...triage,
      cleanLogs: cleanLogs.slice(-1500),
    })
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    return reply.status(500).send({ error: errorMsg })
  }
})

// Webhook do GitHub para auditoria de Pull Requests
app.post('/webhooks/github', async (req, reply) => {
  try {
    const event = req.headers['x-github-event']
    const body = req.body as Record<string, unknown> | null

    if (event === 'pull_request' && body && typeof body === 'object') {
      const action = body.action as string
      if (action === 'opened' || action === 'edited' || action === 'synchronize') {
        const pr = body.pull_request as Record<string, unknown> | undefined
        const repo = body.repository as Record<string, unknown> | undefined
        const fullName = typeof repo?.full_name === 'string' ? repo.full_name : ''

        if (pr && fullName) {
          const result = await auditPullRequest.execute({
            repository: fullName,
            pullNumber: typeof pr.number === 'number' ? pr.number : 0,
            title: typeof pr.title === 'string' ? pr.title : '',
            body: typeof pr.body === 'string' ? pr.body : '',
            author: (pr.user as Record<string, unknown> | undefined)?.login as string | undefined,
            baseBranch: ((pr.base as Record<string, unknown> | undefined)?.ref as string) || 'main',
            headBranch:
              ((pr.head as Record<string, unknown> | undefined)?.ref as string) || 'staging',
            changedFilesCount: typeof pr.changed_files === 'number' ? pr.changed_files : undefined,
          })
          return reply.status(200).send(result)
        }
      }
    }

    return reply.status(200).send({ status: 'ignored' })
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    app.log.error(err, '[GitHub Webhook] Erro ao processar PR')
    return reply.status(500).send({ error: errorMsg })
  }
})

// Endpoint para auditoria sob demanda de PRs
app.post('/analyze/pr', async (req, reply) => {
  try {
    const body = req.body as PRAuditInput
    if (!body?.repository || !body?.pullNumber || !body?.title) {
      return reply.status(400).send({
        error: 'Campos obrigatórios ausentes: repository, pullNumber e title são necessários.',
      })
    }

    const result = await auditPullRequest.execute(body)
    return reply.status(200).send(result)
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    return reply.status(500).send({ error: errorMsg })
  }
})

// Endpoint público para fornecer telemetria agregada de SEO para portfólio e dashboards
app.get('/api/public/seo-stats', async (req, reply) => {
  reply.header('Access-Control-Allow-Origin', '*')
  reply.header('Access-Control-Allow-Methods', 'GET, OPTIONS')
  reply.header('Cache-Control', 'public, max-age=3600')

  try {
    const query = req.query as { days?: string; refresh?: string } | undefined
    const days = query?.days ? Math.min(Math.max(parseInt(query.days, 10) || 30, 7), 90) : 30
    const forceRefresh = query?.refresh === 'true' || query?.refresh === '1'

    const stats = await searchConsole.getPortfolioSummary(days, forceRefresh)
    return reply.status(200).send(stats)
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    app.log.error({ err }, '[SEO Stats] Falha ao coletar métricas do Search Console')
    return reply.status(500).send({
      error: 'Falha ao coletar dados do Google Search Console',
      message: errorMsg,
    })
  }
})

// Endpoint de diagnóstico do status de indexação dos domínios monitorados
app.get('/api/seo/health', async (_req, reply) => {
  reply.header('Access-Control-Allow-Origin', '*')
  try {
    const reports = await searchConsole.checkMonitoredIndexStatus()
    const hasFailures = reports.some(
      r => r.verdict === 'FAIL' || r.coverageState.toLowerCase().includes('unknown'),
    )
    return reply.status(hasFailures ? 207 : 200).send({
      timestamp: new Date().toISOString(),
      monitoredUrls: reports,
    })
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    return reply.status(500).send({ error: errorMsg })
  }
})

// Endpoint público para fornecer telemetria de performance/Lighthouse para portfólio
app.get('/api/public/pagespeed-stats', async (req, reply) => {
  reply.header('Access-Control-Allow-Origin', '*')
  reply.header('Access-Control-Allow-Methods', 'GET, OPTIONS')
  reply.header('Cache-Control', 'public, max-age=21600')

  try {
    const query = req.query as { refresh?: string } | undefined
    const forceRefresh = query?.refresh === 'true' || query?.refresh === '1'
    const stats = await pageSpeed.getPortfolioPageSpeedSummary(forceRefresh)
    return reply.status(200).send(stats)
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    app.log.error({ err }, '[PageSpeed Stats] Falha ao executar auditorias Lighthouse')
    return reply.status(500).send({
      error: 'Falha ao executar auditoria Google PageSpeed',
      message: errorMsg,
    })
  }
})

const start = async () => {
  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' })
    console.log(`🚀 SRE AI Agent running on port ${env.PORT}`)

    // Inicia o listener interativo de comandos do Telegram em background
    telegramListener.start().catch(err => {
      console.error('Falha no listener do Telegram:', err)
    })

    // Inicia o monitoramento proativo de RAM, Disco e Inodes a cada 60s
    hostHealthWatcher.start()

    // Inicia o monitoramento proativo de Segurança (SSH, Root, Supply Chain & Mineradores)
    securityWatcher.start()

    // Executa o probe inicial de conectividade aos monitores
    console.log('\n🔍 [Boot] Checando conectividade com a stack de observabilidade...')
    const report = await checkMonitorsHealth()

    for (const [name, target] of Object.entries(report.monitors)) {
      const icon = target.status === 'UP' ? '✅' : '❌'
      const latency = target.latencyMs !== undefined ? `(${target.latencyMs}ms)` : ''
      const errorMsg = target.error ? `[${target.error}]` : ''
      console.log(
        `  ${icon} ${name.toUpperCase()} (${target.url}): ${target.status} ${latency} ${errorMsg}`.trim(),
      )
    }
    console.log('')
  } catch (err: unknown) {
    app.log.error(err)
    process.exit(1)
  }
}

start()
