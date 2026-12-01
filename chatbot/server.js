/**
 * sure-chatbot — lightweight in-memory chatbot server
 *
 * Showcases:
 *   sure-gentic — LLM provider abstraction (OpenAI, Anthropic, mock)
 *   sure-state  — in-memory entity store for conversation management
 *   sure-ui     — theme CSS injection
 *
 * Dependencies beyond sure-*: zero (uses Node.js built-in http, fs, url)
 *
 * Run:
 *   npm install
 *   node server.js
 *   → http://localhost:3001
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC = path.join(__dirname, 'public')

// ── Helper: JSON body parser (1MB limit — example DoS guard) ──
function parseBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = ''
    let size = 0
    req.on('data', c => {
      size += c.length
      if (size > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      body += c
    })
    req.on('end', () => {
      try { resolve(JSON.parse(body)) } catch { reject(new Error('Invalid JSON')) }
    })
    req.on('error', reject)
  })
}

// Example-only SSRF guard for user-supplied baseUrl (local dev needs
// http://localhost, so we allow http(s) but block cloud metadata +
// non-http schemes).
function assertSafeBaseUrl(baseUrl) {
  if (!baseUrl) return
  let u
  try { u = new URL(baseUrl) } catch { throw new Error('Invalid baseUrl') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('baseUrl must be http(s)')
  if (u.hostname === '169.254.169.254' || u.hostname === 'metadata.google.internal') {
    throw new Error('baseUrl host blocked')
  }
}

// ── Helper: cookie parser ──
function parseCookies(cookieHeader) {
  const result = {}
  if (!cookieHeader) return result
  cookieHeader.split(';').forEach(pair => {
    const eq = pair.indexOf('=')
    if (eq === -1) return
    result[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim())
  })
  return result
}

// ── Helper: serve static file ──
function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase()
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  }
  const fullPath = path.normalize(path.join(PUBLIC, filePath))
  if (!fullPath.startsWith(PUBLIC + path.sep) && fullPath !== PUBLIC) {
    res.writeHead(403); res.end('Forbidden')
    return
  }
  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    // index.html changes on every deploy — never cache it, otherwise users
    // keep running stale UI (missing buttons, old dialogs) with no error.
    const headers = { 'Content-Type': mime[ext] || 'application/octet-stream' }
    if (ext === '.html') headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
    res.writeHead(200, headers)
    res.end(data)
  })
}

// ── Key verification helper (fetch-only, no SDK imports) ──
async function verifyProviderKey(provider, key, baseUrl) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10000)
  const fetchOpts = { signal: controller.signal }
  const cleanup = () => clearTimeout(timeout)

  try {
    if (provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/models', { ...fetchOpts, headers: { Authorization: `Bearer ${key}` } })
      cleanup(); if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      const data = await res.json()
      return `Connected: ${data.data?.length || 0} models available`
    } else if (provider === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/messages', { ...fetchOpts, method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }) })
      cleanup(); if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      return 'Connected: API key is valid'
    } else if (provider === 'google') {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1/models?key=${key}`, fetchOpts)
      cleanup(); if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      return 'Connected: API key is valid'
    } else if (provider === 'openrouter') {
      const orHeaders = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://persona-bot.local', 'X-Title': 'Persona Bot' }
      const res = await fetch('https://openrouter.ai/api/v1/auth/key', { ...fetchOpts, headers: orHeaders })
      cleanup()
      if (res.status === 401) throw new Error('Key rejected by OpenRouter — check your key at https://openrouter.ai/keys')
      if (!res.ok) throw new Error(`OpenRouter auth failed: ${res.status}`)
      const data = await res.json().catch(() => ({}))
      const remaining = data.data?.credits ? ` (${data.data.credits} credits remaining)` : ''
      return 'OpenRouter key valid' + remaining
    } else if (provider === 'openai-compatible') {
      assertSafeBaseUrl(baseUrl)
      const url = (baseUrl || 'http://localhost:8080/v1').replace(/\/+$/, '') + '/models'
      const res = await fetch(url, { ...fetchOpts, headers: { Authorization: `Bearer ${key}` } })
      cleanup(); if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      return `Connected: ${baseUrl || 'local'} endpoint`
    } else if (provider === 'serpapi') {
      // SerpAPI only takes the key as a URL query param (no header).
      const res = await fetch(`https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`, fetchOpts)
      cleanup(); if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      const data = await res.json().catch(() => ({}))
      if (data.error) throw new Error(data.error)
      return 'Connected: SerpAPI key is valid'
    } else if (provider === 'exa') {
      // No key-check endpoint — a 1-result search is the cheapest live check.
      const res = await fetch('https://api.exa.ai/search', { ...fetchOpts, method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key }, body: JSON.stringify({ query: 'test', numResults: 1, type: 'auto' }) })
      cleanup(); if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
      return 'Connected: Exa key is valid'
    }
    cleanup()
    return 'No verification needed'
  } catch (err) {
    cleanup()
    throw err
  }
}

// ── Server state ──
let conversations = []
let messageIdCounter = 0

// Current config — updated via POST /api/config
let currentConfig = {
  provider: 'mock',
  apiKey: '',
  model: '',
  temperature: 0.7,
  theme: 'nord',
  baseUrl: '',
  label: '',
}

// ── API Key Encryption ──
// Example-only: set API_KEY_SECRET (>=32 chars) in production. The dev
// fallback keeps mock mode working locally but must not protect real keys.
if (!process.env.API_KEY_SECRET) {
  console.warn('[keys] WARNING: API_KEY_SECRET not set — using insecure dev key (mock/local only)')
} else if (Buffer.byteLength(process.env.API_KEY_SECRET, 'utf-8') < 32) {
  throw new Error('API_KEY_SECRET must be at least 32 bytes')
}
const ENCRYPTION_KEY = Buffer.from(process.env.API_KEY_SECRET || 'default-dev-key-change-in-production-!!', 'utf-8').slice(0, 32)
const ALGORITHM = 'aes-256-gcm'

function encryptKey(plaintext) {
  const iv = randomBytes(16)
  const cipher = createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv)
  let encrypted = cipher.update(plaintext, 'utf-8', 'hex')
  encrypted += cipher.final('hex')
  const authTag = cipher.getAuthTag().toString('hex')
  return JSON.stringify({ iv: iv.toString('hex'), encrypted, authTag })
}

function decryptKey(encoded) {
  const { iv, encrypted, authTag } = JSON.parse(encoded)
  const decipher = createDecipheriv(ALGORITHM, ENCRYPTION_KEY, Buffer.from(iv, 'hex'))
  decipher.setAuthTag(Buffer.from(authTag, 'hex'))
  let decrypted = decipher.update(encrypted, 'hex', 'utf-8')
  decrypted += decipher.final('utf-8')
  return decrypted
}

// ── Key store (file-backed, encrypted at rest) ──
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'

const KEY_FILE = join(__dirname, '.keys.json')
let keyStore = {}

function loadKeys() {
  try {
    if (existsSync(KEY_FILE)) {
      keyStore = JSON.parse(readFileSync(KEY_FILE, 'utf-8'))
      console.log(`[keys] loaded ${Object.keys(keyStore).length} provider keys from disk`)
    }
  } catch (e) { console.error('[keys] failed to load:', e.message) }
}

function saveKeys() {
  try {
    mkdirSync(dirname(KEY_FILE), { recursive: true })
    writeFileSync(KEY_FILE, JSON.stringify(keyStore, null, 2))
  } catch (e) { console.error('[keys] failed to save:', e.message) }
}

loadKeys()

// ── Tool config (enabled set, persisted server-side) ──
// Shape: { disabled: [<tool name>, ...] } — default is all enabled.
const TOOL_FILE = join(__dirname, '.tools.json')
let disabledTools = new Set()

function loadToolConfig() {
  try {
    if (existsSync(TOOL_FILE)) {
      const data = JSON.parse(readFileSync(TOOL_FILE, 'utf-8'))
      if (Array.isArray(data.disabled)) {
        disabledTools = new Set(data.disabled.filter(x => typeof x === 'string'))
      }
      console.log(`[tools] ${disabledTools.size} tool(s) disabled from disk`)
    }
  } catch (e) { console.error('[tools] failed to load:', e.message) }
}

function saveToolConfig() {
  try {
    writeFileSync(TOOL_FILE, JSON.stringify({ disabled: [...disabledTools] }, null, 2))
  } catch (e) { console.error('[tools] failed to save:', e.message) }
}

// Ensure builtins are registered, then apply the persisted enabled set.
function applyToolConfig() {
  registerBuiltinTools()
  registerFiresearchTools()
  const registry = ToolRegistryService.getInstance()
  for (const t of registry.getAll()) {
    registry.setToolActive(t.id, !disabledTools.has(t.name) && !disabledTools.has(t.id))
  }
}

function enabledToolNames() {
  applyToolConfig()
  return ToolRegistryService.getInstance().getActive().map(t => t.name)
}

// ── Per-request tool trace ──
// runToolLoop returns only { data, toolsUsed }, so the console proof needs its
// own record of what the model actually asked each tool to do. The registry is
// a singleton, so AsyncLocalStorage keeps concurrent requests from mixing
// traces. sure-gentic is untouched: we wrap the instance's existing execute().
const TOOL_TRACE_MAX_ENTRIES = 8
const TOOL_TRACE_MAX_TEXT = 4096
const toolTraceStore = new AsyncLocalStorage()
let toolTracerInstalled = false

function redactSecrets(text) {
  return String(text)
    .replace(/(sk-[a-zA-Z0-9]{10,}|AIza[0-9A-Za-z_-]{35}|ant-api[0-9a-f]{32})/g, '[REDACTED]')
}

function sanitizeTraceValue(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value
  if (typeof value === 'string') return redactSecrets(value)
  if (typeof value !== 'object') return value
  if (depth > 4) return '[max depth]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.slice(0, 50).map(v => sanitizeTraceValue(v, depth + 1, seen))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (Object.keys(out).length >= 50) break
    if (/^(api[-_]?key|key|token|secret|password|authorization|cookie)$/i.test(k)) out[k] = '[REDACTED]'
    else out[k] = sanitizeTraceValue(v, depth + 1, seen)
  }
  return out
}

// Serialize a trace value to a bounded string. This is what /api/chat returns,
// so the client never renders anything larger than 4 KiB per field.
function traceText(value) {
  let text
  if (typeof value === 'string') text = redactSecrets(value)
  else {
    try { text = JSON.stringify(sanitizeTraceValue(value)) } catch { text = redactSecrets(value) }
  }
  if (text === undefined || text === null) text = ''
  if (text.length > TOOL_TRACE_MAX_TEXT) text = text.slice(0, TOOL_TRACE_MAX_TEXT) + '…'
  return text
}

function traceArgs(value) {
  const text = traceText(value)
  // Keep arguments as a JSON object when they fit; the console can then show
  // `$ calculator {"expression":"12*8"}` without double-encoding.
  try { return JSON.parse(text) } catch { return text }
}

function installToolTracer() {
  if (toolTracerInstalled) return
  const registry = ToolRegistryService.getInstance()
  const originalExecute = registry.execute.bind(registry)
  registry.execute = async function tracedExecute(toolId, params, context) {
    const trace = toolTraceStore.getStore()
    if (!trace) return originalExecute(toolId, params, context)
    const started = Date.now()
    try {
      const out = await originalExecute(toolId, params, context)
      if (trace.length < TOOL_TRACE_MAX_ENTRIES) {
        const entry = { name: toolId, args: traceArgs(params), ms: Date.now() - started }
        if (out.success) entry.result = traceText(out.result)
        else entry.error = traceText(out.error || 'Tool failed')
        trace.push(entry)
      }
      return out
    } catch (err) {
      if (trace.length < TOOL_TRACE_MAX_ENTRIES) {
        trace.push({
          name: toolId,
          args: traceArgs(params),
          error: traceText(err instanceof Error ? err.message : String(err)),
          ms: Date.now() - started,
        })
      }
      throw err
    }
  }
  toolTracerInstalled = true
}

// Install once at module load: subsequent registerBuiltinTools() calls add
// handlers, not a new execute method.
installToolTracer()


// Shape for GET /api/tools and POST /api/tools responses.
function toolListJson() {
  applyToolConfig()
  const searchLive = isSearchConfigured()
  const firesearchLive = isFiresearchConfigured()
  return ToolRegistryService.getInstance().listTools().map(t => ({
    name: t.name, description: t.description,
    parameters: t.parameters?.map(p => ({ name: p.name, type: p.type, required: p.required })) || [],
    enabled: t.isActive !== false,
    ...(t.name === 'web_search' ? { live: searchLive } : {}),
    ...(t.name === 'firesearch_search' ? { live: firesearchLive } : {}),
  }))
}

// Feed the builtin web_search handler from the encrypted keystore
// (falls back to SEARCH_API_KEY / EXA_API_KEY env when nothing stored).
function refreshSearchKey() {
  try {
    const serp = keyStore['serpapi']
    const exa = keyStore['exa']
    configureBuiltinTools({
      searchApiKey: serp ? decryptKey(serp.key) : undefined,
      exaApiKey: exa ? decryptKey(exa.key) : undefined,
    })
  } catch {
    configureBuiltinTools()
  }
}

// Feed the firesearch_* tools from the encrypted keystore: the stored
// 'firesearch' key holds the secret API key, baseUrl holds the instance
// host. Secret key never leaves the server (X-API-Key header only).
function refreshFiresearch() {
  try {
    const entry = keyStore['firesearch']
    configureFiresearchTools(entry ? { host: entry.baseUrl || undefined, apiKey: decryptKey(entry.key) } : undefined)
  } catch {
    configureFiresearchTools()
  }
}

loadToolConfig()
refreshSearchKey()
refreshFiresearch()

function maskKey(key) {
  if (key.length <= 8) return '****'
  return key.slice(0, 3) + '...' + key.slice(-4)
}

// ── Auth (built-in SimpleAuth via sure-state) ──

const auth = createSimpleAuth({
  passwordPolicy: { minLength: 4, requireUpper: false, requireDigit: false },
  rateLimit: { maxAttempts: 5, windowMs: 60000, banMs: 60000 },
  cookies: { name: 'sure_session', path: '/', secure: false },
})

// Auto-create demo user in mock mode
if (currentConfig.provider === 'mock') {
  auth.register({ email: 'demo@example.com', password: 'demo' }).catch(() => {})
}

// ── sure-gentic integration ──
import { Agent, BaseSkill, ToolRegistryService, registerBuiltinTools, configureBuiltinTools, isSearchConfigured, registerFiresearchTools, configureFiresearchTools, isFiresearchConfigured } from 'sure-gentic'
import { LLMProviderFactory, OpenAIProvider, AnthropicProvider, GoogleAIStudioProvider, GoogleVertexProvider, OpenAICompatibleProvider, OpenRouterProvider, MockProvider } from 'sure-gentic'

let agent = null

async function getAgent(config) {
  const factory = LLMProviderFactory.getInstance()
  factory.clear()

  const keyFor = (p) => config.apiKey || (keyStore[p] ? decryptKey(keyStore[p].key) : '')
  if (config.provider === 'mock' || config.provider === '') {
    process.env.AI_PROVIDER = 'mock'
    factory.register(new MockProvider())
  } else if (config.provider === 'openai') {
    const key = keyFor('openai')
    process.env.OPENAI_API_KEY = key
    factory.register(new OpenAIProvider(key))
    process.env.AI_PROVIDER = 'openai'
  } else if (config.provider === 'anthropic') {
    const key = keyFor('anthropic')
    process.env.ANTHROPIC_API_KEY = key
    factory.register(new AnthropicProvider(key))
    process.env.AI_PROVIDER = 'anthropic'
  } else if (config.provider === 'google') {
    const key = keyFor('google')
    process.env.GOOGLE_API_KEY = key
    factory.register(new GoogleAIStudioProvider(key))
    process.env.AI_PROVIDER = 'google'
  } else if (config.provider === 'google-vertex') {
    const key = keyFor('google-vertex')
    process.env.GOOGLE_VERTEX_PROJECT = key
    factory.register(new GoogleVertexProvider(key))
    process.env.AI_PROVIDER = 'google-vertex'
  } else if (config.provider === 'openrouter') {
    const key = keyFor('openrouter')
    process.env.OPENROUTER_API_KEY = key
    factory.register(new OpenRouterProvider(key, config.model))
    process.env.AI_PROVIDER = 'openrouter'
  } else if (config.provider === 'openai-compatible') {
    const key = keyFor('openai-compatible')
    const data = keyStore['openai-compatible']
    const baseUrl = config.baseUrl || (data ? data.baseUrl : '') || 'http://localhost:8080/v1'
    process.env.OPENAI_API_KEY = key
    process.env.VISION_BASE_URL = baseUrl
    factory.register(new OpenAICompatibleProvider({
      apiKey: key, baseURL: baseUrl,
      defaultModel: config.model || 'gpt-4o',
    }))
    process.env.AI_PROVIDER = 'openai-compatible'
  }
  if (config.model) process.env.AI_MODEL = config.model
  process.env.AI_TEMPERATURE = String(config.temperature)
  const provider = factory.getProvider(process.env.AI_PROVIDER)
  if (!provider) throw new Error('No provider registered for: ' + process.env.AI_PROVIDER)
  const agent = new Agent(provider)
  applyToolConfig()
  return agent
}

// ── sure-state integration ──
// Using the store pattern: in-memory conversation state
// (In a real app, use createEntityStore from sure-state with an API adapter)
// Here we use a simple mutable store for the in-memory example.
// The same pattern scales to sure-state's createEntityStore when adding persistence.
import { createEventBus, createSimpleAuth } from 'sure-state'

const bus = createEventBus()
bus.on('action', (record) => console.log('[store]', record.kind, record.detail || ''))
bus.on('error', ({ message }) => console.error('[store] error:', message))

function addMessage(conversationId, role, content) {
  const conv = conversations.find(c => c.id === conversationId)
  if (!conv) throw new Error(`Conversation ${conversationId} not found`)
  const message = { id: String(++messageIdCounter), role, content, timestamp: Date.now() }
  conv.messages.push(message)
  // Emit store event (sure-state event bus pattern)
  bus.emit('action', {
    kind: 'create', entityName: 'message', success: true,
    id: '', timestamp: Date.now(), durationMs: 0,
    detail: `${role}: ${content.slice(0, 60)}...`,
  })
  return message
}

// ── GenerateContentSkill (used for SVG/HTML generation) ──
class GenerateContentSkill extends BaseSkill {
  name = 'generate_content'
  description = 'Generate SVG, HTML, or markdown content'
  async execute(ctx) {
    const result = await this.callLLM(ctx._agent, [
      { role: 'system', content: `You generate content based on user requests. 
If the user asks for an SVG, output the SVG code wrapped in \`\`\`svg...\`\`\`.
If the user asks for HTML, output the full HTML wrapped in \`\`\`html...\`\`\`.
Always produce complete, working code.` },
      { role: 'user', content: ctx.prompt },
    ])
    // Detect content type
    const svgMatch = result.match(/```svg\n?([\s\S]*?)```/)
    const htmlMatch = result.match(/```html\n?([\s\S]*?)```/)
    if (svgMatch) {
      panelState = { mode: 'preview', contentType: 'svg', content: svgMatch[1].trim(), title: 'SVG Preview', updatedAt: Date.now() }
    } else if (htmlMatch) {
      panelState = { mode: 'preview', contentType: 'html', content: htmlMatch[1].trim(), title: 'HTML Preview', updatedAt: Date.now() }
    } else {
      panelState = { mode: 'preview', contentType: 'text', content: result, title: 'Content', updatedAt: Date.now() }
    }
    return result
  }
}

// ── Panel state (preview panel content) ──
let panelState = { mode: 'preview', contentType: '', content: '', title: 'Content Preview' }

// ── HTTP Router ──
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const pathname = url.pathname

  // CORS headers — dev-only wide open for local example UI
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  try {
    // ── API routes ──

    // GET /api/config — get current config (apiKey never leaves the server)
    if (req.method === 'GET' && pathname === '/api/config') {
      const { apiKey: _key, ...safe } = currentConfig
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ...safe, hasKey: !!currentConfig.apiKey }))
      return
    }

    // POST /api/config — update config (allowlist only; apiKey via /api/keys)
    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await parseBody(req)
      const bad = ['__proto__', 'constructor', 'prototype'].filter(k => Object.prototype.hasOwnProperty.call(body, k))
      if (bad.length) { res.writeHead(400); res.end(JSON.stringify({ error: 'Forbidden field' })); return }
      const allow = ['provider', 'model', 'temperature', 'theme', 'baseUrl', 'label']
      for (const k of allow) if (body[k] !== undefined) currentConfig[k] = body[k]
      agent = await getAgent(currentConfig)
      const { apiKey: _k, ...safe } = currentConfig
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, config: { ...safe, hasKey: !!currentConfig.apiKey } }))
      return
    }

    // GET /api/panel — get panel state
    if (req.method === 'GET' && pathname === '/api/panel') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(panelState))
      return
    }

    // POST /api/panel — update panel state
    if (req.method === 'POST' && pathname === '/api/panel') {
      const body = await parseBody(req)
      Object.assign(panelState, body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(panelState))
      return
    }

    // GET /api/models — list available models for the current provider
    if (req.method === 'GET' && pathname === '/api/models') {
      try {
        const a = await getAgent(currentConfig)
        let models = []
        try { models = await a.context.provider.getAvailableModels() } catch (e) { models = [] }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ models, provider: currentConfig.provider, selected: currentConfig.model || '' }))
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ models: [], provider: currentConfig.provider, error: err.message }))
      }
      return
    }

    // POST /api/keys/verify — test an API key by making a lightweight call
    if (req.method === 'POST' && pathname === '/api/keys/verify') {
      const body = await parseBody(req)
      const { provider, key, baseUrl } = body
      try {
        assertSafeBaseUrl(baseUrl)
        let result = await verifyProviderKey(provider, key, baseUrl)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, provider, detail: result }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, provider, error: msg }))
      }
      return
    }

    // GET /api/tools — list registered tools with enabled/live status
    if (req.method === 'GET' && pathname === '/api/tools') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ tools: toolListJson() }))
      return
    }

    // POST /api/tools — enable/disable tools: { enabled: { <name>: bool } }
    if (req.method === 'POST' && pathname === '/api/tools') {
      const body = await parseBody(req)
      const enabled = body.enabled
      if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) {
        res.writeHead(400); res.end(JSON.stringify({ error: 'enabled map required, e.g. {"enabled":{"web_search":false}}' })); return
      }
      applyToolConfig()
      const registry = ToolRegistryService.getInstance()
      const bad = Object.keys(enabled).filter(k => !registry.get(k) && !registry.getAll().some(t => t.name === k))
      if (bad.length) { res.writeHead(400); res.end(JSON.stringify({ error: 'Unknown tool(s): ' + bad.join(', ') })); return }
      for (const [k, v] of Object.entries(enabled)) {
        const tool = registry.get(k) ?? registry.getAll().find(t => t.name === k)
        if (v) disabledTools.delete(tool.name)
        else disabledTools.add(tool.name)
      }
      saveToolConfig()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, tools: toolListJson() }))
      return
    }

    // ── Key management routes ──

    // GET /api/keys — list configured providers with masked keys
    if (req.method === 'GET' && pathname === '/api/keys') {
      const providers = Object.entries(keyStore).map(([provider, data]) => {
        let masked = 'undecryptable'
        try { masked = maskKey(decryptKey(data.key)) } catch {}
        return { provider, status: 'configured', masked, baseUrl: data.baseUrl || '' }
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ providers }))
      return
    }

    // POST /api/keys — add or rotate a key
    if (req.method === 'POST' && pathname === '/api/keys') {
      const body = await parseBody(req)
      const { provider, key, baseUrl } = body
      if (!provider || !key) { res.writeHead(400); res.end(JSON.stringify({ error: 'provider and key required' })); return }
      assertSafeBaseUrl(baseUrl)
      keyStore[provider] = { key: encryptKey(key), baseUrl: baseUrl || '' }
      saveKeys()
      if (provider === 'serpapi' || provider === 'exa') refreshSearchKey()
      if (provider === 'firesearch') refreshFiresearch()
      console.log(`[key] ${provider} key ${maskKey(key)} configured${baseUrl ? ' url=' + baseUrl : ''}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ provider, status: 'configured', masked: maskKey(key), baseUrl: baseUrl || '' }))
      return
    }

    // POST /api/keys/:provider/verify — verify a stored key
    if (req.method === 'POST' && pathname.match(/^\/api\/keys\/[^\/]+\/verify$/)) {
      const provider = pathname.split('/')[3]
      const data = keyStore[provider]
      if (!data) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: 'Key not found' })); return }
      try {
        const key = decryptKey(data.key)
        const detail = await verifyProviderKey(provider, key, data.baseUrl || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ provider, ok: true, detail }))
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ provider, ok: false, error: err instanceof Error ? err.message : String(err) }))
      }
      return
    }

    // DELETE /api/keys/:provider — delete a key
    if (req.method === 'DELETE' && pathname.startsWith('/api/keys/')) {
      const provider = pathname.slice('/api/keys/'.length)
      delete keyStore[provider]
      saveKeys()
      if (provider === 'serpapi' || provider === 'exa') refreshSearchKey()
      if (provider === 'firesearch') refreshFiresearch()
      res.writeHead(200)
      res.end(JSON.stringify({ ok: true }))
      return
    }

    // ── Auth routes ──

    // POST /api/auth/register
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      const body = await parseBody(req)
      try {
        const session = await auth.register({ email: body.email, password: body.password })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ identity: session.identity }))
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err.message }))
      }
      return
    }

    // POST /api/auth/login
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await parseBody(req)
      try {
        const session = await auth.login({ email: body.email, password: body.password })
        res.setHeader('Set-Cookie', `sure_session=${session.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ identity: session.identity }))
      } catch (err) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err.message }))
      }
      return
    }

    // POST /api/auth/logout
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const cookie = parseCookies(req.headers.cookie || '')
      if (cookie.sure_session) await auth.logout(cookie.sure_session)
      res.setHeader('Set-Cookie', 'sure_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0')
      res.writeHead(200)
      res.end('{}')
      return
    }

    // GET /api/auth/session
    if (req.method === 'GET' && pathname === '/api/auth/session') {
      const cookie = parseCookies(req.headers.cookie || '')
      if (cookie.sure_session) {
        const session = await auth.getSession(cookie.sure_session)
        if (session) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ identity: session.identity }))
          return
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ authenticated: false }))
      return
    }

    // GET /api/conversations — list conversations
    if (req.method === 'GET' && pathname === '/api/conversations') {
      const summary = conversations.map(c => ({
        id: c.id,
        title: c.title,
        messageCount: c.messages.length,
        createdAt: c.createdAt,
        lastMessageAt: c.messages.length > 0 ? c.messages[c.messages.length - 1].timestamp : c.createdAt,
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(summary))
      return
    }

    // POST /api/conversations — create new conversation
    if (req.method === 'POST' && pathname === '/api/conversations') {
      const conv = {
        id: String(Date.now()),
        title: `Chat ${conversations.length + 1}`,
        messages: [],
        createdAt: Date.now(),
      }
      conversations.push(conv)
      bus.emit('action', { kind: 'create', entityName: 'conversation', success: true, id: '', timestamp: Date.now(), durationMs: 0, detail: conv.id })
      if (conversations.length > 50) conversations = conversations.slice(-50)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(conv))
      return
    }

    // POST /api/chat — send a message, get a response
    if (req.method === 'POST' && pathname === '/api/chat') {
      // 5MB body cap: message history plus a base64 attachment (~3MB max client-side)
      const body = await parseBody(req, 5 * 1024 * 1024)
      const { conversationId, message, attachment } = body

      if (!conversationId || !message) {
        res.writeHead(400)
        res.end(JSON.stringify({ error: 'conversationId and message required' }))
        return
      }

      // Ensure conversation exists (client manages state via cookies; server adapts)
      let conv = conversations.find(c => c.id === conversationId)
      if (!conv) {
        conv = { id: conversationId, title: message.slice(0, 50), messages: [], createdAt: Date.now() }
        conversations.push(conv)
        if (conversations.length > 50) conversations = conversations.slice(-50)
      }

      // Build LLM messages — convert to ContentPart[] if attachment present
      // Limits: 5MB data, image/* + pdf/xls/docx allowlist (memory + LLM cost guard)
      const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain']
      function toContentParts(msgText, att) {
        if (att && att.data && att.mime) {
          if (!ALLOWED_MIME.includes(att.mime) && !att.mime.startsWith('image/')) throw new Error('Attachment type not allowed')
          if (att.data.length > 5 * 1024 * 1024) throw new Error('Attachment too large (5MB max)')
          const isImage = att.mime.startsWith('image/')
          if (isImage) {
            return [
              { type: 'text', text: msgText },
              { type: 'image_url', image_url: { url: att.data.startsWith('data:') ? att.data : 'data:' + att.mime + ';base64,' + att.data } },
            ]
          }
          // File (PDF, XLS, DOCX, etc.) — use the file content type
          const base64 = att.data.startsWith('data:') ? att.data.split(',')[1] || att.data : att.data
          return [
            { type: 'text', text: msgText },
            { type: 'file', file: { data: base64, mimeType: att.mime, name: att.name || 'file' } },
          ]
        }
        return msgText
      }

      const userContent = toContentParts(message, attachment)
      addMessage(conversationId, 'user', typeof userContent === 'string' ? userContent : JSON.stringify(userContent))

      // Build conversation history for LLM
      conv = conversations.find(c => c.id === conversationId)
      const messages = conv.messages.map(m => {
        let content = m.content
        // Check if stored content was a JSON ContentPart[] (from a previous attachment)
        try { const p = JSON.parse(content); if (Array.isArray(p)) content = p } catch {}
        return { role: m.role, content }
      })

      // Call LLM via sure-gentic Agent + Skill
      try {
        agent = await getAgent(currentConfig)

        // Content generation detection: require an explicit creation verb +
        // content noun to avoid hijacking normal chat ("what is html?").
        const lowerMsg = message.toLowerCase()
        const wantsContent = /\b(generate|create|make|build|draw|render)\b.*\b(svg|html|logo|landing-?page|page|quiz)\b/.test(lowerMsg)
        if (wantsContent) {
          const skill = new GenerateContentSkill()
          const result = await agent.run(skill, { prompt: message, _agent: agent.context })
          const reply = addMessage(conversationId, 'assistant', (result.data || 'Generated').substring(0, 500))
          // panelState already mutated in-process by the skill — no self-fetch needed
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ message: reply, panelState }))
          return
        }

        // Agentic loop: the model may call registered tools (web_search,
        // calculator, current_time) via Agent.runToolLoop. Single-shot
        // ChatSkill retired — the loop subsumes it (no-tool turns behave
        // identically: one completion, straight answer). The AsyncLocalStorage
        // scope is what lets the registry tracer attach calls to this request.
        const toolTrace = []
        const result = await toolTraceStore.run(toolTrace, () => agent.runToolLoop(
          [{ role: 'system', content: 'You are a helpful assistant. You have tools: web_search (web facts, people, news), calculator (math expressions), current_time (date/time), firesearch_search (own indexes). When the user asks something a tool answers better — a calculation, the time/date, fresh facts — call the tool instead of guessing. Say when you used one.' }, ...messages],
          { maxRounds: 5, allowedTools: enabledToolNames() },
        ))

        const content = result.success ? result.data : `Error: ${result.error}`
        const reply = addMessage(conversationId, 'assistant', content)
        conv.title = conv.messages[0]?.content?.slice(0, 50) ?? conv.title

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: reply, toolsUsed: result.toolsUsed || [], toolTrace }))
      } catch (err) {
        bus.emit('error', { message: err.message, kind: 'chat' })
        const reply = addMessage(conversationId, 'assistant', `Error: ${err.message}`)
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err.message, message: reply }))
      }
      return
    }

    // GET /api/theme — get theme CSS by name (with the opt-in CRT console layer)
    if (req.method === 'GET' && pathname === '/api/theme') {
      const themeName = url.searchParams.get('name') || 'nord'
      try {
        const { compose } = await import('sure-ui')
        let css
        try {
          css = compose({ theme: themeName, console: true })
        } catch {
          // compose() rejects unknown theme names — same 404 as the old map.
          res.writeHead(404); res.end('Theme not found'); return
        }
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
        res.end(css)
      } catch {
        res.writeHead(500); res.end('Theme load failed')
      }
      return
    }

    // GET / — serve index.html
    if (pathname === '/' || pathname === '') {
      serveStatic(res, 'index.html')
      return
    }

    // All other paths — try static file
    serveStatic(res, pathname)
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: err.message }))
  }
})

const PORT = 3001
server.listen(PORT, () => {
  console.log(`sure-chatbot listening on http://localhost:${PORT}`)
  console.log(`Default provider: ${currentConfig.provider} (mock mode — no API key needed)`)
  console.log(`Set provider, key, model from the settings drawer in the UI`)
})
