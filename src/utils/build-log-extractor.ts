/**
 * Utilitário para sanitizar e extrair cirurgicamente o trecho relevante de erro
 * a partir de logs brutos do Coolify ou de pipelines de CI/CD.
 */
export function extractCleanBuildLogs(rawLogs: string): string {
  if (!rawLogs || !rawLogs.trim()) return ''

  let text = rawLogs.trim()

  // 1. Se os logs vierem no formato JSON Array do Coolify: [{"command":..., "output": "..."}]
  const firstBracket = text.indexOf('[')
  const lastBracket = text.lastIndexOf(']')
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const candidate = text.slice(firstBracket, lastBracket + 1)
    try {
      const items = JSON.parse(candidate)
      if (Array.isArray(items) && items.length > 0) {
        text = items
          .filter((item: unknown): item is { output: string; hidden?: boolean } =>
            Boolean(
              item &&
                typeof item === 'object' &&
                'output' in item &&
                typeof (item as Record<string, unknown>).output === 'string' &&
                !(item as Record<string, unknown>).hidden,
            ),
          )
          .map(item => item.output.trimEnd())
          .filter(Boolean)
          .join('\n')
      }
    } catch {
      // Se não for JSON válido, segue com o texto original
    }
  }

  // Remove códigos ANSI de cor/terminal
  text = text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')

  const lines = text.split('\n')

  // Filtra linhas de ruído excessivo de avisos de secrets do Coolify/Docker
  const filtered = lines.filter(line => {
    const l = line.trim()
    if (l.startsWith('- SecretsUsedInArgOrEnv:')) return false
    if (l.includes('warnings found (use docker --debug to expand)')) return false
    if (l.startsWith('Gracefully shutting down')) return false
    return true
  })

  // 2. Busca pela mensagem de erro do compilador/testes (TypeScript, ESLint, Webpack, Nest, Next, etc.)
  let compilationErrorIdx = -1
  for (let i = filtered.length - 1; i >= 0; i--) {
    const l = filtered[i]
    if (
      l.includes('- error TS') ||
      /\bTS\d{4,5}\b/.test(l) ||
      l.includes('SyntaxError:') ||
      l.includes('TypeError:') ||
      l.includes('ReferenceError:') ||
      l.includes('ERR_PNPM_') ||
      l.includes('npm ERR!') ||
      l.includes('Failed to compile') ||
      l.includes('Compilation failed') ||
      l.includes('Module not found:') ||
      l.includes('Cannot find module')
    ) {
      compilationErrorIdx = i
      break
    }
  }

  // Se achou erro de compilação específico
  if (compilationErrorIdx !== -1) {
    // Procura o comando de build antes desse erro (ex: RUN pnpm build ou $ nest build)
    let startIdx = Math.max(0, compilationErrorIdx - 10)
    for (let i = compilationErrorIdx; i >= Math.max(0, compilationErrorIdx - 30); i--) {
      const l = filtered[i]
      if (
        l.includes('RUN pnpm build') ||
        l.includes('RUN npm run build') ||
        l.includes('pnpm build') ||
        l.includes('npm run build') ||
        l.includes('nest build') ||
        l.includes('next build') ||
        l.includes('cargo build') ||
        l.includes('go build') ||
        l.includes('tsc')
      ) {
        startIdx = i
        break
      }
    }

    // Procura o fim do erro (exit code 1 ou término da saída de erro)
    let endIdx = Math.min(filtered.length - 1, compilationErrorIdx + 15)
    for (
      let i = compilationErrorIdx;
      i < Math.min(filtered.length, compilationErrorIdx + 25);
      i++
    ) {
      const l = filtered[i]
      if (
        l.includes('exit code: 1') ||
        l.includes('Command failed with exit code 1') ||
        l.includes('failed to solve:')
      ) {
        endIdx = i
        break
      }
    }

    return filtered
      .slice(startIdx, endIdx + 1)
      .join('\n')
      .trim()
  }

  // 3. Caso não seja erro de compilação (ex.: erro de Dockerfile, pnpm install, rede, etc.)
  let exitCodeIdx = -1
  for (let i = filtered.length - 1; i >= 0; i--) {
    const l = filtered[i]
    if (
      l.includes('exit code: 1') ||
      l.includes('exit code 1') ||
      l.includes('failed to solve:') ||
      l.includes('Command execution failed')
    ) {
      exitCodeIdx = i
      break
    }
  }

  if (exitCodeIdx !== -1) {
    const start = Math.max(0, exitCodeIdx - 30)
    return filtered
      .slice(start, exitCodeIdx + 1)
      .join('\n')
      .trim()
  }

  // 4. Fallback padrão: últimas 30 linhas
  return filtered.slice(-30).join('\n').trim()
}
