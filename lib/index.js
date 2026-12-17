// AI savings-plan balance and free token quota for the dsh-go app.
import { createHash, createHmac } from 'node:crypto'

export const name = 'local-volc-package'

const HOST = 'open.volcengineapi.com'
const REGION = 'cn-beijing'
const SERVICE = 'billing'
const VERSION = '2022-01-01'
const REF_AK = 'VOLC_BALANCE_AK'
const REF_SK = 'VOLC_BALANCE_SK'
const FINANCE_URL = 'https://console.volcengine.com/finance/instance/subscription'

// The plan bought on 2026-12-17: AI节省计划-递减型-200元-1个月.
const PLAN = {
  instanceId: 'Spn-2000001255301488514',
  total: 200,
  startMonth: '2026-12',
  expiry: new Date('2027-01-17T15:59:59+08:00'),
}

class VolcError extends Error {
  constructor(kind, message) {
    super(message)
    this.kind = kind
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest()
}

function buildRequest(method, action, payload, credentials, now = new Date()) {
  const datetime = now.toISOString().replace(/\.\d{3}Z$/u, 'Z').replace(/[:\-]/gu, '')
  const day = datetime.slice(0, 8)
  const query = `Action=${encodeURIComponent(action)}&Version=${VERSION}`
  const url = `https://${HOST}/?${query}`
  const scope = `${day}/${REGION}/${SERVICE}/request`
  const sign = (canonical) => {
    const stringToSign = ['HMAC-SHA256', datetime, scope, sha256Hex(canonical)].join('\n')
    let key = hmac(credentials.sk, day)
    key = hmac(key, REGION)
    key = hmac(key, SERVICE)
    key = hmac(key, 'request')
    return hmac(key, stringToSign).toString('hex')
  }

  if (method === 'GET') {
    const signedHeaders = 'x-date'
    const canonical = ['GET', '/', query, `x-date:${datetime}\n`, signedHeaders, sha256Hex('')].join('\n')
    const signature = sign(canonical)
    return {
      url,
      method: 'GET',
      headers: {
        'X-Date': datetime,
        Authorization: `HMAC-SHA256 Credential=${credentials.ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
    }
  }

  const body = JSON.stringify(payload ?? {})
  const bodyHash = sha256Hex(body)
  const signedHeaders = 'x-content-sha256;x-date'
  const canonical = ['POST', '/', query, `x-content-sha256:${bodyHash}\nx-date:${datetime}\n`, signedHeaders, bodyHash].join('\n')
  const signature = sign(canonical)
  return {
    url,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Date': datetime,
      'X-Content-Sha256': bodyHash,
      Authorization: `HMAC-SHA256 Credential=${credentials.ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body,
  }
}

async function loadCredentials(ctx) {
  const credentials = ctx.get('credentials')
  if (!credentials) throw new VolcError('missing', '缺少凭据服务')
  const accessKey = await credentials.resolve(REF_AK)
  const secretKey = await credentials.resolve(REF_SK)
  if (!accessKey?.value || !secretKey?.value) throw new VolcError('missing', '未配置查询密钥')
  return { ak: accessKey.value, sk: secretKey.value }
}

async function callBilling(credentials, method, action, payload) {
  const request = buildRequest(method, action, payload, credentials)
  let response
  try {
    response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(15000),
    })
  } catch {
    throw new VolcError('network', '连不上火山引擎')
  }
  let body
  try {
    body = await response.json()
  } catch {
    body = undefined
  }
  const apiError = body?.ResponseMetadata?.Error
  if (apiError?.Code === 'AccessDenied') throw new VolcError('forbidden', '没有查询权限')
  if (apiError || !response.ok) throw new VolcError('failed', '火山引擎返回了错误')
  return body?.Result ?? {}
}

async function fetchAccount(credentials) {
  const result = await callBilling(credentials, 'GET', 'QueryBalanceAcct')
  return {
    available: result.AvailableBalance ?? '0',
    cash: result.CashBalance ?? '0',
    credit: result.CreditLimit ?? '0',
    freeze: result.FreezeAmount ?? '0',
    arrears: result.ArrearsBalance ?? '0',
  }
}

async function fetchFreeTokens(credentials) {
  const result = await callBilling(credentials, 'POST', 'ListResourcePackages', {
    ResourceType: 'Package',
    MaxResults: '20',
  })
  const list = Array.isArray(result.List) ? result.List : []
  const pack = list.find((item) => item.ConfigurationCode === 'DeepSeek_V4.1_flash_free_inference_resource_pack')
    ?? list.find((item) => item.Product === 'ark_open_source_llm' && /DeepSeek-V4\.1-flash/u.test(item.ConfigurationName ?? ''))
  if (!pack) return null
  return {
    total: Number(pack.TotalAmount),
    available: Number(pack.AvailableAmount),
    unit: pack.Unit ?? 'token',
    expiry: pack.ExpiryTime ?? '',
  }
}

function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

function monthsBetween(startMonth, endMonth) {
  const [startYear, startMonthNumber] = startMonth.split('-').map(Number)
  const [endYear, endMonthNumber] = endMonth.split('-').map(Number)
  const months = []
  let year = startYear
  let month = startMonthNumber
  while (year < endYear || (year === endYear && month <= endMonthNumber)) {
    months.push(`${year}-${String(month).padStart(2, '0')}`)
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
    if (months.length > 24) break
  }
  return months
}

function roundMoney(value) {
  return Math.round(value * 100) / 100
}

async function fetchPlan(credentials) {
  const now = new Date()
  if (now.getTime() > PLAN.expiry.getTime()) {
    return { expired: true, used: PLAN.total, remaining: 0 }
  }

  let used = 0
  for (const month of monthsBetween(PLAN.startMonth, monthKey(now))) {
    let offset = 0
    for (let page = 0; page < 20; page += 1) {
      const result = await callBilling(credentials, 'POST', 'ListBillDetail', {
        BillPeriod: month,
        Limit: 300,
        Offset: offset,
        GroupTerm: 0,
        GroupPeriod: 2,
        NeedRecordNum: 1,
      })
      const rows = Array.isArray(result.List) ? result.List : []
      for (const row of rows) {
        if (row.SavingPlanDeductionSpID !== PLAN.instanceId) continue
        const amount = Number(row.SavingPlanDeductionDiscountAmount || 0)
        if (Number.isFinite(amount)) used += amount
      }
      offset += rows.length
      const total = Number(result.Total ?? 0)
      if (rows.length === 0 || offset >= total) break
    }
  }

  const clamped = Math.min(PLAN.total, Math.max(0, used))
  return {
    expired: false,
    used: roundMoney(clamped),
    remaining: roundMoney(Math.max(0, PLAN.total - clamped)),
  }
}

function formatMoney(value) {
  if (value === undefined || value === null || value === '') return '—'
  const number = Number(value)
  if (!Number.isFinite(number)) return String(value)
  return `¥${number.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatCount(value) {
  if (value === undefined || value === null || value === '') return '—'
  const number = Number(value)
  if (!Number.isFinite(number)) return String(value)
  return number.toLocaleString('zh-CN')
}

function compactTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  if (number >= 10000) return `${(number / 10000).toFixed(2)}万`
  return String(Math.round(number))
}

function updatedLabel() {
  const now = new Date()
  return `更新于 ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

function errorText(error) {
  if (error?.kind === 'missing') return '未配置'
  if (error?.kind === 'forbidden') return '无权限'
  if (error?.kind === 'network') return '网络失败'
  return '查询失败'
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const loadStrip = async () => {
      const credentials = await loadCredentials(ctx)
      const [planResult, tokenResult] = await Promise.allSettled([
        fetchPlan(credentials),
        fetchFreeTokens(credentials),
      ])
      const plan = planResult.status === 'fulfilled' ? planResult.value : null
      const tokens = tokenResult.status === 'fulfilled' ? tokenResult.value : null

      if (plan === null) {
        return { text: `套餐 ${errorText(planResult.reason)}`, tone: 'warn' }
      }
      if (plan.expired) return { text: '套餐已过期', tone: 'warn' }

      let text = `套餐 ${formatMoney(plan.remaining)}`
      if (tokens && tokens.available > 0) text += ` · 赠${compactTokens(tokens.available)}tok`
      return { text: text.slice(0, 24), tone: plan.remaining <= 0 ? 'warn' : undefined }
    }

    ctx.dshGo.strip('volc-plan-strip', (scope, emit) => {
      let stopped = false
      let busy = false
      const load = async () => {
        if (busy || stopped) return
        busy = true
        try {
          const value = await loadStrip()
          if (!stopped) emit(value)
        } catch (error) {
          if (!stopped) emit({ text: `套餐 ${errorText(error)}`, tone: 'warn' })
        } finally {
          busy = false
        }
      }
      void load()
      const timer = setInterval(() => void load(), 60_000)
      return () => {
        stopped = true
        clearInterval(timer)
      }
    })

    ctx.dshGo.panel('volc-plan', {
      view: () => ({
        type: 'stack',
        title: '套餐余额',
        children: [
          {
            type: 'metric',
            label: '套餐余额',
            value: { $: 'data.planBalance' },
            caption: { $: 'data.planCaption' },
          },
          {
            type: 'progress',
            value: { $: 'data.used' },
            max: { $: 'data.total' },
            label: { $: 'data.usedLabel' },
          },
          {
            type: 'keyValue',
            items: [
              { label: '套餐总额', value: { $: 'data.totalLabel' } },
              { label: '免费 token', value: { $: 'data.freeToken' } },
              { label: '有效期至', value: { $: 'data.expiry' } },
              { label: '账户余额', value: { $: 'data.accountBalance' } },
            ],
          },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.tone' } },
          {
            type: 'actions',
            items: [
              { label: '刷新', action: 'refresh', style: 'primary' },
              { label: '费用中心', action: 'finance' },
            ],
          },
        ],
      }),
      data: (scope, emit) => {
        let stopped = false
        let busy = false
        const load = async () => {
          if (busy || stopped) return
          busy = true
          try {
            const credentials = await loadCredentials(ctx)
            const [planResult, tokenResult, accountResult] = await Promise.allSettled([
              fetchPlan(credentials),
              fetchFreeTokens(credentials),
              fetchAccount(credentials),
            ])
            const plan = planResult.status === 'fulfilled' ? planResult.value : null
            const tokens = tokenResult.status === 'fulfilled' ? tokenResult.value : null
            const account = accountResult.status === 'fulfilled' ? accountResult.value : null
            if (stopped) return

            const failed = []
            if (plan === null) failed.push('套餐')
            if (tokenResult.status === 'rejected') failed.push('免费 token')
            if (accountResult.status === 'rejected') failed.push('账户余额')

            let planBalance = '—'
            let planCaption = '—'
            let used = 0
            let usedLabel = '—'
            if (plan !== null) {
              planBalance = plan.expired ? '¥0.00' : formatMoney(plan.remaining)
              planCaption = plan.expired ? '套餐已过期' : `按账单估算 · ${updatedLabel()}`
              used = plan.used
              usedLabel = `已用 ${formatMoney(plan.used)} / ${formatMoney(PLAN.total)}`
            }

            const freeToken = tokens
              ? `${formatCount(tokens.available)} / ${formatCount(tokens.total)}`
              : '—'

            let note = '套餐余额按账单估算，可能有几分钟延迟。'
            let tone = 'info'
            if (failed.length > 0) {
              note = `${failed.join('、')}暂时查不到，套餐余额仅供参考。`
              tone = plan === null ? 'bad' : 'warn'
            }
            if (plan?.expired) {
              note = '这份套餐已过期，未用完的额度已失效。'
              tone = 'warn'
            }

            emit({
              planBalance,
              planCaption,
              used,
              total: PLAN.total,
              usedLabel,
              totalLabel: formatMoney(PLAN.total),
              freeToken,
              expiry: '2027-01-17 15:59',
              accountBalance: account ? formatMoney(account.available) : '—',
              note,
              tone,
            })
          } catch (error) {
            if (stopped) return
            emit({
              planBalance: '—',
              planCaption: '—',
              used: 0,
              total: PLAN.total,
              usedLabel: '—',
              totalLabel: formatMoney(PLAN.total),
              freeToken: '—',
              expiry: '2027-01-17 15:59',
              accountBalance: '—',
              note: `套餐查询失败：${errorText(error)}。`,
              tone: 'bad',
            })
          } finally {
            busy = false
          }
        }
        void load()
        const timer = setInterval(() => void load(), 60_000)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      },
      actions: {
        refresh: () => ({ refresh: true }),
        finance: () => ({ link: FINANCE_URL }),
      },
    })
  })
}
