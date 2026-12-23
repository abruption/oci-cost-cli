import { spawnSync, type SpawnSyncReturns } from 'node:child_process'

const CRON_FIELD = /^[\d*,\-/]+$/

/**
 * Validates a single cron field beyond the character-set check: rejects
 * empty list elements (e.g. `1,,2`, a leading/trailing comma, or a bare
 * `/` with no step) and reversed ranges (e.g. `5-3`, where start > end).
 * Still not a full RFC-compliant parser — e.g. it doesn't bounds-check
 * values against each field's valid range (0-59 for minutes, etc.).
 */
function isValidCronField(field: string): boolean {
  if (!CRON_FIELD.test(field)) return false
  for (const part of field.split(',')) {
    if (part.length === 0) return false // e.g. '1,,2' or a leading/trailing comma

    const [range, step, ...extra] = part.split('/')
    if (extra.length > 0 || step === '') return false // e.g. 'a/b/c' or a bare trailing '/'

    if (range === '*') continue
    const rangeMatch = range.match(/^(\d+)-(\d+)$/)
    if (rangeMatch && Number(rangeMatch[1]) > Number(rangeMatch[2])) return false // e.g. '5-3'
  }
  return true
}

/**
 * Lightweight sanity check for a standard 5-field cron expression
 * (minute hour day-of-month month day-of-week). Not a full RFC-compliant
 * parser — just enough to stop an obviously malformed expression from
 * being written into the user's crontab.
 */
export function isValidCronExpression(expr: string): boolean {
  if (/[\r\n]/.test(expr)) return false
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return false
  return fields.every(isValidCronField)
}

/**
 * Quote a single argv token for safe inclusion in a POSIX shell command
 * line. Crontab entries are executed via `sh -c`, so joining trailing argv
 * tokens with a bare space (as `install-cron` used to) both (a) lets shell
 * metacharacters in a token be interpreted by cron every time the job fires
 * — a command-injection vector — and (b) loses the original argv boundary
 * for any token containing whitespace, silently corrupting it when cron
 * re-splits the line. Always-quoting (even already-"safe" tokens) keeps the
 * logic simple and avoids having to enumerate "dangerous" characters.
 */
export function shellQuoteArg(arg: string): string {
  if (/[\r\n]/.test(arg)) throw new Error('scheduled command arguments must not contain line breaks')
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Quotes one argv token for both cron and the shell. Cron treats a literal
 * percent sign as a command terminator before `sh -c` sees it, even inside
 * shell quotes. Expressing percent through POSIX `printf` keeps the crontab
 * command free of `%` entirely and preserves any adjacent backslashes.
 */
export function cronQuoteArg(arg: string): string {
  return arg.split('%').map(shellQuoteArg).join(`"$(printf '\\045')"`)
}

function validateCommand(command: string): void {
  if (/[\r\n]/.test(command)) throw new Error('scheduled command must not contain line breaks')
}

export interface CrontabIO {
  read(): string
  write(content: string): void
}

type CrontabListResult = Pick<SpawnSyncReturns<string>, 'error' | 'signal' | 'status' | 'stdout' | 'stderr'>

function crontabDiagnostic(stderr: string): string {
  return stderr.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 500)
}

export function parseCrontabListing({ error, signal, status, stdout, stderr }: CrontabListResult): string {
  if (error) throw new Error(`crontab read failed: ${error.message}`, { cause: error })
  if (signal) throw new Error(`crontab read failed: terminated by ${signal}`)
  if (status === 0) return stdout

  // Cronie and BSD cron also use exit 1 for other errors. Only an explicit
  // missing-table diagnostic with no partial listing permits a first install.
  if (status === 1 && stdout === '' && /^(?:crontab: )?no crontab for [^\s:\p{Cc}]+(?:\r?\n)?$/u.test(stderr)) {
    return ''
  }

  const detail = crontabDiagnostic(stderr)
  throw new Error(`crontab read failed (exit ${status ?? 'unknown'})${detail ? `: ${detail}` : ''}`)
}

/** Real crontab(1) access — swapped out in tests via dependency injection. */
export const realCrontabIO: CrontabIO = {
  read(): string {
    const result = spawnSync('crontab', ['-l'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
    const listing = parseCrontabListing(result)
    if (result.status === 0 && result.stderr) console.error(crontabDiagnostic(result.stderr))
    return listing
  },
  write(content: string): void {
    const res = spawnSync('crontab', ['-'], { input: content, encoding: 'utf8' })
    if (res.status !== 0) {
      throw new Error(`crontab write failed: ${res.stderr || res.error?.message || 'unknown error'}`)
    }
  },
}

export interface InstallCronResult {
  installed: boolean
  alreadyPresent: boolean
  /** True when an entry using the pre-percent-safe serialization was removed. */
  migratedLegacy: boolean
  line: string
  /** True when `dryRun` was requested — `write()` was never called. */
  dryRun: boolean
}

/**
 * Idempotently adds `<cronExpr> <command>` to the user's crontab. Running
 * this twice with the same expression+command does not create a duplicate
 * line.
 *
 * With `dryRun: true`, still reads the current crontab to determine
 * `alreadyPresent` (an honest preview), but never calls `io.write()`.
 */
export function installCronJob(
  cronExpr: string,
  command: string,
  io: CrontabIO = realCrontabIO,
  dryRun = false,
  legacyCommands: string[] = [],
): InstallCronResult {
  if (!isValidCronExpression(cronExpr)) {
    throw new Error(`invalid cron expression: '${cronExpr}' (expected 5 space-separated fields)`)
  }
  validateCommand(command)
  legacyCommands.forEach(validateCommand)

  const line = `${cronExpr} ${command}`
  const legacyLines = [...new Set(legacyCommands.map((legacyCommand) => `${cronExpr} ${legacyCommand}`))].filter(
    (legacyLine) => legacyLine !== line,
  )
  const existing = io.read()
  const lines = existing.split('\n').filter((l) => l.trim().length > 0)
  const hasCurrent = lines.includes(line)
  const hasLegacy = legacyLines.some((legacyLine) => lines.includes(legacyLine))

  if (hasCurrent && !hasLegacy) {
    return { installed: false, alreadyPresent: true, migratedLegacy: false, line, dryRun }
  }

  if (dryRun) {
    return { installed: false, alreadyPresent: hasCurrent, migratedLegacy: hasLegacy, line, dryRun: true }
  }

  const updated = lines.filter((existingLine) => !legacyLines.includes(existingLine))
  if (!hasCurrent) updated.push(line)
  io.write(updated.join('\n') + '\n')
  return { installed: !hasCurrent, alreadyPresent: hasCurrent, migratedLegacy: hasLegacy, line, dryRun: false }
}

export interface UninstallCronResult {
  removed: boolean
  /** True when the current or legacy `<cronExpr> <command>` line was found. */
  found: boolean
  /** True when a matching entry used the pre-percent-safe serialization. */
  legacyFound: boolean
  line: string
  /** True when `dryRun` was requested — `write()` was never called. */
  dryRun: boolean
}

/**
 * Removes the exact `<cronExpr> <command>` line previously written by
 * `installCronJob` — same composition (cron expression + shell-quoted
 * command), so `uninstall-cron` must be called with the same `--cron` and
 * trailing `-- <subcommand> [flags]` that were used to install it. Leaves
 * every other crontab line untouched.
 */
export function uninstallCronJob(
  cronExpr: string,
  command: string,
  io: CrontabIO = realCrontabIO,
  dryRun = false,
  legacyCommands: string[] = [],
): UninstallCronResult {
  if (!isValidCronExpression(cronExpr)) {
    throw new Error(`invalid cron expression: '${cronExpr}' (expected 5 space-separated fields)`)
  }
  validateCommand(command)
  legacyCommands.forEach(validateCommand)

  const line = `${cronExpr} ${command}`
  const legacyLines = [...new Set(legacyCommands.map((legacyCommand) => `${cronExpr} ${legacyCommand}`))].filter(
    (legacyLine) => legacyLine !== line,
  )
  const existing = io.read()
  const lines = existing.split('\n').filter((l) => l.trim().length > 0)
  const hasCurrent = lines.includes(line)
  const legacyFound = legacyLines.some((legacyLine) => lines.includes(legacyLine))

  if (!hasCurrent && !legacyFound) {
    return { removed: false, found: false, legacyFound: false, line, dryRun }
  }

  if (dryRun) {
    return { removed: false, found: true, legacyFound, line, dryRun: true }
  }

  const matchingLines = new Set([line, ...legacyLines])
  const remaining = lines.filter((existingLine) => !matchingLines.has(existingLine))
  io.write(remaining.length > 0 ? remaining.join('\n') + '\n' : '')
  return { removed: true, found: true, legacyFound, line, dryRun: false }
}

/**
 * Every crontab line this tool could have installed contains its own
 * script path (see `buildScheduledCommand`), which always includes the
 * package name — so a substring match on `marker` is enough to separate
 * this tool's cron lines from a user's unrelated ones, without needing to
 * track installed jobs in a separate state file.
 */
export function listCronJobs(io: CrontabIO = realCrontabIO, marker = 'oci-cost-cli'): string[] {
  const existing = io.read()
  return existing.split('\n').filter((l) => l.trim().length > 0 && l.includes(marker))
}
