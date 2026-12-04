import { ServerCollector, type HostMetrics } from 'collectors/server'
import { TelegramNotifier } from 'notifiers/telegram'

type AlertLevel = 'OK' | 'WARN' | 'CRIT'

interface ResourceState {
  level: AlertLevel
  lastAlertAt: number
  value: number
}

export class HostHealthWatcher {
  private isRunning = false
  private timer?: NodeJS.Timeout
  private readonly checkIntervalMs = 60 * 1000 // A cada 60 segundos
  private readonly alertCooldownMs = 60 * 60 * 1000 // 1 hora de cooldown para o mesmo nível

  private state: Record<'ram' | 'disk' | 'inodes' | 'load', ResourceState> = {
    ram: { level: 'OK', lastAlertAt: 0, value: 0 },
    disk: { level: 'OK', lastAlertAt: 0, value: 0 },
    inodes: { level: 'OK', lastAlertAt: 0, value: 0 },
    load: { level: 'OK', lastAlertAt: 0, value: 0 },
  }

  constructor(
    private readonly server = new ServerCollector(),
    private readonly telegram = new TelegramNotifier(),
  ) {}

  start() {
    if (this.isRunning) return
    this.isRunning = true
    console.log('🛡️ [HostHealthWatcher] Monitor proativo de RAM, Disco e Inodes iniciado (intervalo: 60s)...')

    // Executa a primeira checagem após 10 segundos do boot
    setTimeout(() => {
      this.check().catch(err => console.error('[HostHealthWatcher] Erro na checagem:', err))
    }, 10000)

    this.timer = setInterval(() => {
      this.check().catch(err => console.error('[HostHealthWatcher] Erro na checagem:', err))
    }, this.checkIntervalMs)
  }

  stop() {
    this.isRunning = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private async check(): Promise<void> {
    const metrics = await this.server.getHostMetrics()
    const now = Date.now()

    // 1. Avaliar Memória RAM
    await this.evaluateMetric({
      key: 'ram',
      title: 'Memória RAM do Servidor',
      value: metrics.memory.usedPercent,
      warnThreshold: 85,
      critThreshold: 92,
      now,
      currentText: `\`${metrics.memory.usedGB} GB\` usados de \`${metrics.memory.totalGB} GB\` (Livre: \`${metrics.memory.freeGB} GB\`)`,
      extraDetails: this.formatTopContainers(metrics),
    })

    // 2. Avaliar Disco
    if (metrics.disk.totalGB > 0) {
      await this.evaluateMetric({
        key: 'disk',
        title: 'Armazenamento em Disco (Storage)',
        value: metrics.disk.usedPercent,
        warnThreshold: 82,
        critThreshold: 90,
        now,
        currentText: `\`${metrics.disk.usedGB} GB\` usados de \`${metrics.disk.totalGB} GB\` (Livre: \`${metrics.disk.freeGB} GB\`)`,
      })
    }

    // 3. Avaliar Inodes
    if (metrics.inodes.total > 0) {
      await this.evaluateMetric({
        key: 'inodes',
        title: 'Inodes do Sistema de Arquivos (Tabela de Arquivos)',
        value: metrics.inodes.usedPercent,
        warnThreshold: 80,
        critThreshold: 88,
        now,
        currentText: `\`${metrics.inodes.used.toLocaleString()}\` usados de \`${metrics.inodes.total.toLocaleString()}\` (Livres: \`${metrics.inodes.free.toLocaleString()}\`)`,
        actionSuggestion:
          '💡 _Inodes esgotam quando há muitos arquivos pequenos (logs, sessões órfãs ou cache do npm/docker). Rode `docker system prune` ou limpe logs antigos._',
      })
    }

    // 4. Avaliar Load Average
    const maxRecommendedLoad = metrics.cpuCores * 2.5
    const load5 = metrics.loadAvg['5m']
    if (load5 > maxRecommendedLoad) {
      await this.evaluateMetric({
        key: 'load',
        title: 'Carga de CPU (Load Average 5m)',
        value: Math.round((load5 / metrics.cpuCores) * 100),
        warnThreshold: 200,
        critThreshold: 300,
        now,
        currentText: `Load 5m: \`${load5}\` em servidor com \`${metrics.cpuCores} vCPUs\``,
      })
    }
  }

  private async evaluateMetric(params: {
    key: 'ram' | 'disk' | 'inodes' | 'load'
    title: string
    value: number
    warnThreshold: number
    critThreshold: number
    now: number
    currentText: string
    extraDetails?: string
    actionSuggestion?: string
  }): Promise<void> {
    const current = this.state[params.key]
    let newLevel: AlertLevel = 'OK'

    if (params.value >= params.critThreshold) {
      newLevel = 'CRIT'
    } else if (params.value >= params.warnThreshold) {
      newLevel = 'WARN'
    }

    // Caso 1: Recuperação (estava em alerta e agora normalizou < 78%)
    if (current.level !== 'OK' && params.value < params.warnThreshold - 5) {
      console.log(`[HostHealthWatcher] Recurso ${params.key} normalizado para ${params.value}%`)
      this.state[params.key] = { level: 'OK', lastAlertAt: params.now, value: params.value }

      await this.telegram.sendMessage(
        `✅ *[Recurso Normalizado]*\n` +
          `*${params.title}* retornou ao nível seguro!\n\n` +
          `• Nível atual: *${params.value}%*\n` +
          `• Detalhes: ${params.currentText}`,
      )
      return
    }

    // Caso 2: Disparo de Alerta (novo nível ou expirou o cooldown de 1h)
    if (newLevel !== 'OK') {
      const isLevelEscalation = (current.level === 'WARN' && newLevel === 'CRIT')
      const isCooldownExpired = (params.now - current.lastAlertAt) > this.alertCooldownMs

      if (current.level !== newLevel || isLevelEscalation || isCooldownExpired) {
        this.state[params.key] = { level: newLevel, lastAlertAt: params.now, value: params.value }

        const icon = newLevel === 'CRIT' ? '🚨 [ALERTA CRÍTICO DE CAPACIDADE]' : '⚠️ [AVISO DE ALTA UTILIZAÇÃO]'
        let alertMsg = `${icon}\n`
        alertMsg += `*Recurso:* ${params.title}\n`
        alertMsg += `*Utilização:* *${params.value}%*\n`
        alertMsg += `*Status:* ${params.currentText}\n`

        if (params.extraDetails) {
          alertMsg += `\n${params.extraDetails}\n`
        }

        if (params.actionSuggestion) {
          alertMsg += `\n${params.actionSuggestion}\n`
        }

        console.log(`[HostHealthWatcher] Disparando alerta ${newLevel} para ${params.key}: ${params.value}%`)
        await this.telegram.sendMessage(alertMsg)
      }
    }
  }

  private formatTopContainers(metrics: HostMetrics): string {
    if (!metrics.containers || metrics.containers.length === 0) return ''
    let text = `📦 *Top Consumidores de RAM na VPS:*\n`
    for (const c of metrics.containers.slice(0, 5)) {
      const mem = c.memoryGB >= 1 ? `${c.memoryGB} GB` : `${c.memoryMB} MB`
      text += `  • \`${c.name}\`: *${mem}*\n`
    }
    return text
  }
}
