import fs from 'node:fs'
import http from 'node:http'
import { env } from 'config/env'

export interface SshLoginEvent {
  timestamp: string
  user: string
  ip: string
  port?: string
  authMethod: 'publickey' | 'password' | 'other'
  keyType?: string
  fingerprint?: string
  isKnown: boolean
}

export interface SshBruteForceAttacker {
  ip: string
  attempts: number
  targetUsers: string[]
  firstAttempt: string
  lastAttempt: string
}

export interface ContainerThreat {
  containerId: string
  containerName: string
  suspiciousProcess: string
  pid: string
  threatType: 'MINING' | 'REVERSE_SHELL' | 'PORT_SCANNER' | 'SUSPICIOUS_SCRIPT'
  severity: 'HIGH' | 'CRITICAL'
  details: string
}

export interface SecurityReport {
  scannedAt: string
  threatLevel: 'SECURE' | 'WARNING' | 'CRITICAL'
  authLogAvailable: boolean
  ssh: {
    acceptedLogins: SshLoginEvent[]
    totalFailedAttempts: number
    topBruteForceAttackers: SshBruteForceAttacker[]
  }
  sudo: {
    recentCommands: Array<{ timestamp: string; user: string; command: string }>
  }
  containers: {
    scannedCount: number
    threatsFound: ContainerThreat[]
  }
}

// Assinaturas de processos de mineração de criptomoeda e ferramentas de ataque conhecidas
const MALICIOUS_PROCESS_PATTERNS = [
  { pattern: /\bxmrig\b/i, type: 'MINING' as const, severity: 'CRITICAL' as const, name: 'XMRig Monero Miner' },
  { pattern: /\bkdevtmpfsi\b/i, type: 'MINING' as const, severity: 'CRITICAL' as const, name: 'Kinsing/kdevtmpfsi Cryptominer' },
  { pattern: /\bkinsing\b/i, type: 'MINING' as const, severity: 'CRITICAL' as const, name: 'Kinsing Malware' },
  { pattern: /\bminerd\b/i, type: 'MINING' as const, severity: 'CRITICAL' as const, name: 'CPUMiner (minerd)' },
  { pattern: /stratum\+tcp:\/\//i, type: 'MINING' as const, severity: 'CRITICAL' as const, name: 'Stratum Mining Pool Connection' },
  { pattern: /cryptonight/i, type: 'MINING' as const, severity: 'CRITICAL' as const, name: 'CryptoNight Mining Algorithm' },
  { pattern: /bash\s+-i\s+>&?\s*\/dev\/tcp\//i, type: 'REVERSE_SHELL' as const, severity: 'CRITICAL' as const, name: 'Bash TCP Reverse Shell' },
  { pattern: /\b(zmap|masscan)\b/i, type: 'PORT_SCANNER' as const, severity: 'HIGH' as const, name: 'Network Port Scanner' },
]

export class SecurityCollector {
  private readonly dockerSocket = '/var/run/docker.sock'
  private readonly logPaths = [
    `${env.HOST_LOG_PATH}/auth.log`,
    '/var/log/host/auth.log',
    '/var/log/auth.log',
    '/var/log/secure',
  ]

  private getKnownFingerprints(): string[] {
    if (!env.SSH_KNOWN_FINGERPRINTS) return []
    return env.SSH_KNOWN_FINGERPRINTS.split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  }

  private resolveAuthLogFile(): string | null {
    for (const p of this.logPaths) {
      if (fs.existsSync(p)) {
        return p
      }
    }
    return null
  }

  private dockerGet<T>(path: string): Promise<T | null> {
    return new Promise(resolve => {
      if (!fs.existsSync(this.dockerSocket)) {
        return resolve(null)
      }

      const req = http.get({ socketPath: this.dockerSocket, path }, res => {
        let data = ''
        res.on('data', chunk => {
          data += chunk
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(data) as T)
          } catch {
            resolve(null)
          }
        })
      })

      req.on('error', () => resolve(null))
      req.setTimeout(3500, () => {
        req.destroy()
        resolve(null)
      })
    })
  }

  async scanContainerThreats(): Promise<{ scannedCount: number; threatsFound: ContainerThreat[] }> {
    const threats: ContainerThreat[] = []
    let scanned = 0

    interface DockerContainer {
      Id: string
      Names: string[]
      State?: string
    }

    const containers = (await this.dockerGet<DockerContainer[]>('/containers/json')) ?? []

    for (const c of containers) {
      scanned++
      const cName = (c.Names && c.Names[0] ? c.Names[0].replace(/^\//, '') : c.Id.slice(0, 12))

      interface TopResult {
        Titles?: string[]
        Processes?: string[][]
      }

      const top = await this.dockerGet<TopResult>(`/containers/${c.Id}/top?ps_args=aux`)
      if (!top || !top.Processes || !top.Titles) continue

      const cmdIndex = top.Titles.findIndex(t => t.toUpperCase() === 'CMD' || t.toUpperCase() === 'COMMAND')
      const pidIndex = top.Titles.findIndex(t => t.toUpperCase() === 'PID')

      for (const proc of top.Processes) {
        const cmd = cmdIndex >= 0 ? proc[cmdIndex] : proc.join(' ')
        const pid = pidIndex >= 0 ? proc[pidIndex] : 'unknown'

        for (const signature of MALICIOUS_PROCESS_PATTERNS) {
          if (signature.pattern.test(cmd)) {
            threats.push({
              containerId: c.Id.slice(0, 12),
              containerName: cName,
              suspiciousProcess: cmd.slice(0, 150),
              pid,
              threatType: signature.type,
              severity: signature.severity,
              details: `Processo detectado corresponde à assinatura: ${signature.name}`,
            })
          }
        }
      }
    }

    return { scannedCount: scanned, threatsFound: threats }
  }

  parseAuthLogs(maxLines = 1500): {
    available: boolean
    accepted: SshLoginEvent[]
    totalFailed: number
    bruteForceAttackers: SshBruteForceAttacker[]
    sudoCommands: Array<{ timestamp: string; user: string; command: string }>
  } {
    const logFile = this.resolveAuthLogFile()
    if (!logFile) {
      return {
        available: false,
        accepted: [],
        totalFailed: 0,
        bruteForceAttackers: [],
        sudoCommands: [],
      }
    }

    try {
      const stats = fs.statSync(logFile)
      // Lê até os últimos 300KB do arquivo para não consumir memória excessiva
      const readSize = Math.min(stats.size, 300 * 1024)
      const buffer = Buffer.alloc(readSize)
      const fd = fs.openSync(logFile, 'r')
      fs.readSync(fd, buffer, 0, readSize, Math.max(0, stats.size - readSize))
      fs.closeSync(fd)

      const lines = buffer.toString('utf-8').split('\n').filter(Boolean).slice(-maxLines)
      const knownFingerprints = this.getKnownFingerprints()

      const acceptedLogins: SshLoginEvent[] = []
      let totalFailed = 0
      const attackerMap = new Map<string, { count: number; users: Set<string>; first: string; last: string }>()
      const sudoCommands: Array<{ timestamp: string; user: string; command: string }> = []

      // Regex para SSH Accepted
      const acceptedRegex = /^(\w+\s+\d+\s+\d+:\d+:\d+).*sshd\[\d+\]:\s+Accepted\s+(publickey|password)\s+for\s+(\w+)\s+from\s+([^\s]+)(?:\s+port\s+(\d+))?(?:.*ssh2:\s*(\w+)\s+([^\s]+))?/i

      // Regex para SSH Failed / Invalid
      const failedRegex = /^(\w+\s+\d+\s+\d+:\d+:\d+).*sshd\[\d+\]:\s+(?:Failed password|Failed none|Invalid user)\s+(?:for\s+(?:invalid user\s+)?(\w+))?\s*from\s+([^\s]+)/i

      // Regex para Sudo commands
      const sudoRegex = /^(\w+\s+\d+\s+\d+:\d+:\d+).*sudo:\s+(\w+)\s*:.*COMMAND=(.+)$/i

      for (const line of lines) {
        // 1. Accepted Login
        const accMatch = line.match(acceptedRegex)
        if (accMatch) {
          const [, ts, method, user, ip, port, keyType, fp] = accMatch
          const normalizedFp = fp ? fp.trim().toLowerCase() : ''
          const isKnown =
            knownFingerprints.length === 0
              ? true // se nenhuma chave foi configurada explicitamente, não marca falso positivo
              : knownFingerprints.some(kf => normalizedFp.includes(kf) || kf.includes(normalizedFp))

          acceptedLogins.push({
            timestamp: ts,
            user,
            ip,
            port,
            authMethod: method.toLowerCase() === 'publickey' ? 'publickey' : 'password',
            keyType,
            fingerprint: fp,
            isKnown,
          })
          continue
        }

        // 2. Failed / Scanner Attempt
        const failMatch = line.match(failedRegex)
        if (failMatch) {
          totalFailed++
          const [, ts, user, ip] = failMatch
          if (ip) {
            const entry = attackerMap.get(ip) || {
              count: 0,
              users: new Set<string>(),
              first: ts,
              last: ts,
            }
            entry.count++
            if (user) entry.users.add(user)
            entry.last = ts
            attackerMap.set(ip, entry)
          }
          continue
        }

        // 3. Sudo Command
        const sudoMatch = line.match(sudoRegex)
        if (sudoMatch) {
          const [, ts, user, cmd] = sudoMatch
          sudoCommands.push({ timestamp: ts, user, command: cmd.slice(0, 100) })
        }
      }

      // Ordena atacantes por quantidade de tentativas
      const bruteForceAttackers: SshBruteForceAttacker[] = Array.from(attackerMap.entries())
        .map(([ip, data]) => ({
          ip,
          attempts: data.count,
          targetUsers: Array.from(data.users).slice(0, 5),
          firstAttempt: data.first,
          lastAttempt: data.last,
        }))
        .sort((a, b) => b.attempts - a.attempts)
        .slice(0, 5)

      return {
        available: true,
        accepted: acceptedLogins.slice(-10),
        totalFailed,
        bruteForceAttackers,
        sudoCommands: sudoCommands.slice(-8),
      }
    } catch (err: unknown) {
      console.warn('[SecurityCollector] Erro ao ler auth.log:', err)
      return {
        available: false,
        accepted: [],
        totalFailed: 0,
        bruteForceAttackers: [],
        sudoCommands: [],
      }
    }
  }

  async getSecurityReport(): Promise<SecurityReport> {
    const [authData, containerData] = await Promise.all([
      Promise.resolve(this.parseAuthLogs(2000)),
      this.scanContainerThreats(),
    ])

    let threatLevel: 'SECURE' | 'WARNING' | 'CRITICAL' = 'SECURE'

    if (containerData.threatsFound.length > 0) {
      threatLevel = 'CRITICAL'
    } else {
      const hasUnknownRoot = authData.accepted.some(
        a => !a.isKnown && (a.user === 'root' || a.authMethod === 'password'),
      )
      if (hasUnknownRoot) {
        threatLevel = 'CRITICAL'
      } else if (authData.totalFailed > 100) {
        threatLevel = 'WARNING'
      }
    }

    return {
      scannedAt: new Date().toISOString(),
      threatLevel,
      authLogAvailable: authData.available,
      ssh: {
        acceptedLogins: authData.accepted,
        totalFailedAttempts: authData.totalFailed,
        topBruteForceAttackers: authData.bruteForceAttackers,
      },
      sudo: {
        recentCommands: authData.sudoCommands,
      },
      containers: containerData,
    }
  }
}
