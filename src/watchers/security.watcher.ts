import { env } from 'config/env'
import { TelegramNotifier } from 'notifiers/telegram'
import { SecurityCollector, type ContainerThreat, type SshLoginEvent } from 'collectors/security'

export class SecurityWatcher {
  private isRunning = false
  private timer?: NodeJS.Timeout
  private readonly checkIntervalMs = 2 * 60 * 1000 // A cada 2 minutos
  private lastSeenLoginTimestamp = ''
  private alertedAttackerIps = new Set<string>()
  private alertedThreatKeys = new Set<string>()

  constructor(
    private readonly security = new SecurityCollector(),
    private readonly telegram = new TelegramNotifier(),
  ) {}

  start() {
    if (this.isRunning) return
    this.isRunning = true
    console.log('🛡️ [SecurityWatcher] Monitor de Segurança e Intrusão ativo (SSH, Root, Supply Chain & Mineradores)...')

    // Executa primeira checagem após 15 segundos do boot
    setTimeout(() => {
      this.check().catch(err => console.error('[SecurityWatcher] Erro na checagem inicial:', err))
    }, 15000)

    this.timer = setInterval(() => {
      this.check().catch(err => console.error('[SecurityWatcher] Erro na checagem periódica:', err))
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
    const report = await this.security.getSecurityReport()

    // 1. Verificar novos logins SSH
    await this.processSshLogins(report.ssh.acceptedLogins)

    // 2. Verificar processos maliciosos / cryptominers nos containers
    await this.processContainerThreats(report.containers.threatsFound)

    // 3. Verificar atacantes persistentes de brute-force
    await this.processBruteForceAttackers(report.ssh.topBruteForceAttackers)
  }

  private async processSshLogins(logins: SshLoginEvent[]): Promise<void> {
    if (logins.length === 0) return

    // Se é a primeira execução, guarda o último timestamp e não dispara retroativo
    if (!this.lastSeenLoginTimestamp) {
      this.lastSeenLoginTimestamp = logins[logins.length - 1].timestamp
      return
    }

    const newLogins: SshLoginEvent[] = []
    let foundPrevious = false

    for (const login of logins) {
      if (foundPrevious) {
        newLogins.push(login)
      } else if (login.timestamp === this.lastSeenLoginTimestamp) {
        foundPrevious = true
      }
    }

    // Se o timestamp anterior rolou fora do buffer, processa o último
    const candidates = foundPrevious ? newLogins : [logins[logins.length - 1]]

    for (const login of candidates) {
      this.lastSeenLoginTimestamp = login.timestamp

      // Cenário A: Login com Chave Desconhecida ou via Senha (CRÍTICO)
      if (!login.isKnown || login.authMethod === 'password') {
        const authWarning = login.authMethod === 'password' ? '⚠️ *MÉTODO:* Autenticação por Senha (Inseguro!)' : '⚠️ *CHAVE NÃO CADASTRADA NA ALLOWLIST!*'
        const msg =
          `🚨 *[ALERTA DE SEGURANÇA: NOVO LOGIN SSH]*\n\n` +
          `Foi detectada uma sessão SSH bem-sucedida no servidor!\n` +
          `• *Usuário:* \`${login.user}\`\n` +
          `• *Origem (IP):* \`${login.ip}\`\n` +
          `• *Horário:* \`${login.timestamp}\`\n` +
          `• *Tipo de Chave:* \`${login.keyType || 'N/A'}\`\n` +
          `• *Fingerprint:* \`${login.fingerprint || 'N/A'}\`\n\n` +
          `${authWarning}\n\n` +
          `_Se você não reconhece este acesso, revogue as chaves no servidor imediatamente!_`

        console.warn(`[SecurityWatcher] ALERTA DE SEGURANÇA: Login SSH não reconhecido de ${login.ip} para ${login.user}`)
        await this.telegram.sendMessage(msg)
      } else if (env.SSH_ALERT_ON_KNOWN_KEYS) {
        // Cenário B: Login de chave autorizada (notificação informativa opcional)
        const msg =
          `ℹ️ *[Login SSH Autorizado]*\n` +
          `• *Usuário:* \`${login.user}\`\n` +
          `• *IP:* \`${login.ip}\` às \`${login.timestamp}\`\n` +
          `• *Chave:* \`${login.fingerprint?.slice(0, 20)}...\``

        await this.telegram.sendMessage(msg)
      } else {
        console.log(`[SecurityWatcher] Login SSH reconhecido de ${login.ip} (silenciado para evitar alerta repetido)`)
      }
    }
  }

  private async processContainerThreats(threats: ContainerThreat[]): Promise<void> {
    for (const threat of threats) {
      const key = `${threat.containerId}:${threat.pid}:${threat.threatType}`
      if (this.alertedThreatKeys.has(key)) continue

      this.alertedThreatKeys.add(key)

      const msg =
        `🚨 *[AMEAÇA DE SEGURANÇA DETECTADA EM CONTAINER]*\n\n` +
        `Um processo malicioso foi identificado em execução!\n` +
        `• *Container:* \`${threat.containerName}\` (\`${threat.containerId}\`)\n` +
        `• *Tipo de Ameaça:* *${threat.threatType}* (Gravidade: *${threat.severity}*)\n` +
        `• *PID:* \`${threat.pid}\`\n` +
        `• *Comando:* \`${threat.suspiciousProcess}\`\n\n` +
        `⚠️ *Detalhes:* ${threat.details}\n\n` +
        `💡 *Ação Recomendada:* Isole o container com \`docker stop ${threat.containerId}\` e investigue dependências comprometidas.`

      console.error(`[SecurityWatcher] AMEAÇA CRÍTICA: ${threat.details} no container ${threat.containerName}`)
      await this.telegram.sendMessage(msg)
    }
  }

  private async processBruteForceAttackers(
    attackers: Array<{ ip: string; attempts: number; targetUsers: string[] }>,
  ): Promise<void> {
    for (const att of attackers) {
      if (att.attempts >= 40 && !this.alertedAttackerIps.has(att.ip)) {
        this.alertedAttackerIps.add(att.ip)

        const msg =
          `⚠️ *[Ataque Brute-Force SSH Detectado]*\n\n` +
          `Um IP externo realizou um volume anormal de tentativas de invasão:\n` +
          `• *IP Atacante:* \`${att.ip}\`\n` +
          `• *Tentativas Bloqueadas:* *${att.attempts}*\n` +
          `• *Usuários Alvo:* \`${att.targetUsers.join(', ')}\`\n\n` +
          `💡 *Comando para bloqueio imediato no firewall:*\n` +
          `\`ufw insert 1 deny from ${att.ip}\``

        console.warn(`[SecurityWatcher] Atacante brute force detectado: ${att.ip} (${att.attempts} tentativas)`)
        await this.telegram.sendMessage(msg)
      }
    }
  }
}
