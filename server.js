#!/usr/bin/env bun
// lm-detector 转发代理（把 worker/main.js 的 CF Worker 入口跑在 Bun 上）
// 用途：浏览器跨域受限时，网页通过 /api/proxy 经本服务转发到目标 LLM API
// 额外：/api/proxy/models —— 本机新增，一键拉取上游模型列表（上游无此功能，属本地补丁）
// 额外：全局 fetch 统一走 mihomo（Bun 不认 HTTPS_PROXY 环境变量，必须按请求传 proxy）
//       本机在阿里云，直连 OpenAI/Anthropic 等境外 API 会超时，必须过代理。
import proxy from './worker/main.js'

const PORT = Number(process.env.PORT || 8081)
const ALLOWED = process.env.ALLOWED_ORIGINS || 'https://lm.3567888.xyz'
const UPSTREAM_PROXY = process.env.UPSTREAM_PROXY || 'http://127.0.0.1:7890'
const PROXY_OFF = process.env.NO_UPSTREAM_PROXY === '1'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

// ---- 让所有出站 fetch 自动过 mihomo（本地/内网地址除外） ----
const LOCAL_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1|\[::1\])/i
const realFetch = globalThis.fetch.bind(globalThis)
const isLocalHost = (host) => LOCAL_HOST.test(host) || host === '::1'

globalThis.fetch = function patchedFetch(input, init) {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
  let host = ''
  try {
    host = new URL(String(raw)).hostname
  } catch {
    /* 相对地址或非法 URL：交给原 fetch 报错 */
  }
  const shouldProxy = !PROXY_OFF && host !== '' && !isLocalHost(host)
  if (!shouldProxy) return realFetch(input, init)
  // 调用方自己指定了 proxy（含显式置空）就不覆盖
  if (init && Object.prototype.hasOwnProperty.call(init, 'proxy')) return realFetch(input, init)
  return realFetch(input, { ...(init || {}), proxy: UPSTREAM_PROXY })
}

// 拉模型列表：统一走上面的 fetch（mihomo 按规则分流，国内站会被 GEOIP,CN 直连）
async function listModels(base, apiKey) {
  const clean = String(base || '').trim().replace(/\/+$/, '')
  if (!clean) return json({ error: '接口地址为空' }, 400)
  const roots = clean.endsWith('/v1') ? [clean, clean.replace(/\/v1$/, '')] : [clean, `${clean}/v1`]
  const urls = roots.map((r) => `${r}/models`)
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    Accept: 'application/json',
    'User-Agent': 'lm-detector/1.0',
  }
  let lastError = ''
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) })
      if (!res.ok) {
        lastError = `HTTP ${res.status} · ${url}`
        continue
      }
      const data = await res.json()
      const list = data?.data ?? data?.models ?? []
      const ids = list
        .map((m) => (typeof m === 'string' ? m : (m?.id ?? m?.name)))
        .filter((x) => typeof x === 'string' && x.length > 0)
      if (ids.length) return json({ models: ids, endpoint: url })
      lastError = `接口返回空列表 · ${url}`
    } catch (err) {
      lastError = `${err instanceof Error ? err.message : String(err)} · ${url}`
    }
  }
  return json({ error: lastError || '获取模型列表失败' }, 502)
}

Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url)

    if (url.pathname === '/api/proxy/models') {
      const origin = req.headers.get('origin')
      if (origin && origin !== url.origin && !ALLOWED.split(',').map((s) => s.trim()).includes(origin)) {
        return json({ error: 'origin not allowed' }, 403)
      }
      if (req.method !== 'POST') return json({ error: '请用 POST' }, 405)
      const body = await req.json().catch(() => null)
      if (!body || typeof body.url !== 'string' || typeof body.apiKey !== 'string') {
        return json({ error: '缺少 url 或 apiKey' }, 400)
      }
      return listModels(body.url, body.apiKey)
    }

    if (url.pathname === '/api/proxy') {
      return proxy.fetch(req, { ALLOWED_ORIGINS: ALLOWED })
    }

    return new Response(
      JSON.stringify({ service: 'fingerpoint-api-proxy', formats: ['openai', 'responses', 'anthropic'] }),
      { headers: { 'content-type': 'application/json', 'access-control-allow-origin': ALLOWED } },
    )
  },
})
console.log(
  `[lm-detector] proxy listening on 127.0.0.1:${PORT}, allowed=${ALLOWED}, upstream=${PROXY_OFF ? 'DIRECT(off)' : UPSTREAM_PROXY}`,
)
