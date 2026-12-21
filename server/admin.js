import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { cancelDeploy, getDeployStatus, reconcileDeployStatus, startDeploy } from './deploy.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..')
const DEPLOY_ROOT = path.resolve(process.env.DEPLOY_ROOT || APP_ROOT)
const RUNNER_PATH = path.join(__dirname, 'deploy-runner.js')

const COOKIE_NAME = 'my_tools_admin'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const LOGIN_WINDOW_MS = 10 * 60 * 1000
const LOGIN_MAX_ATTEMPTS = 8

const loginAttempts = new Map()

function readAdminConfig() {
  const envUser = process.env.ADMIN_USERNAME
  const envPassword = process.env.ADMIN_PASSWORD
  if (envUser && envPassword) {
    return { username: envUser, password: envPassword }
  }

  const configPath = process.env.ADMIN_CONFIG || path.join(APP_ROOT, '.admin.json')
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (
      typeof data.username === 'string' &&
      typeof data.password === 'string' &&
      data.username &&
      data.password
    ) {
      return { username: data.username, password: data.password }
    }
  } catch {
    // 未配置或配置文件不可读
  }
  return null
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest()
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(hashValue(a), hashValue(b))
}

function sessionSecret(config) {
  return crypto
    .createHash('sha256')
    .update(`my-tools-admin:${config.username}:${config.password}`)
    .digest()
}

function signSession(payload, config) {
  return crypto
    .createHmac('sha256', sessionSecret(config))
    .update(payload)
    .digest('base64url')
}

function createSessionToken(config) {
  const payload = Buffer.from(
    JSON.stringify({ u: config.username, exp: Date.now() + SESSION_TTL_MS })
  ).toString('base64url')
  return `${payload}.${signSession(payload, config)}`
}

function verifySessionToken(token, config) {
  if (typeof token !== 'string') return false
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return false

  const expected = signSession(payload, config)
  const givenBuffer = Buffer.from(signature)
  const expectedBuffer = Buffer.from(expected)
  if (
    givenBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(givenBuffer, expectedBuffer)
  ) {
    return false
  }

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return data.u === config.username && typeof data.exp === 'number' && data.exp > Date.now()
  } catch {
    return false
  }
}

function parseCookies(header) {
  const cookies = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    try {
      cookies[key] = decodeURIComponent(value)
    } catch {
      cookies[key] = value
    }
  }
  return cookies
}

function getSession(req) {
  const config = readAdminConfig()
  if (!config) return { configured: false, authenticated: false, username: null }
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
  const authenticated = verifySessionToken(token, config)
  return {
    configured: true,
    authenticated,
    username: authenticated ? config.username : null
  }
}

function setSessionCookie(req, res, value, maxAgeSeconds) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https'
  const parts = [
    `${COOKIE_NAME}=${value}`,
    'Path=/api/admin',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`
  ]
  if (secure) parts.push('Secure')
  res.setHeader('Set-Cookie', parts.join('; '))
}

function requireAuth(req, res, next) {
  const session = getSession(req)
  if (!session.configured) {
    return res.status(503).json({ error: '后台尚未配置管理员账号' })
  }
  if (!session.authenticated) {
    return res.status(401).json({ error: '请先登录' })
  }
  next()
}

function getAttemptRecord(key) {
  const now = Date.now()
  const existing = loginAttempts.get(key)
  if (existing && now - existing.start < LOGIN_WINDOW_MS) return existing
  const fresh = { count: 0, start: now }
  loginAttempts.set(key, fresh)
  return fresh
}

function pruneAttempts() {
  const now = Date.now()
  for (const [key, record] of loginAttempts) {
    if (now - record.start >= LOGIN_WINDOW_MS) loginAttempts.delete(key)
  }
}

export function registerAdminRoutes(app) {
  try {
    reconcileDeployStatus(DEPLOY_ROOT)
  } catch (err) {
    console.error('同步发布状态失败:', err)
  }

  const router = express.Router()
  router.use(express.json({ limit: '10kb' }))
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  router.get('/session', (req, res) => {
    res.json(getSession(req))
  })

  router.post('/login', (req, res) => {
    const config = readAdminConfig()
    if (!config) {
      return res.status(503).json({
        error: '后台尚未配置管理员账号，请在服务器上设置 ADMIN_USERNAME / ADMIN_PASSWORD 或创建 .admin.json。'
      })
    }

    const clientKey = req.ip || req.socket.remoteAddress || 'unknown'
    const record = getAttemptRecord(clientKey)
    if (record.count >= LOGIN_MAX_ATTEMPTS) {
      return res.status(429).json({ error: '尝试次数过多，请 10 分钟后再试。' })
    }

    const { username, password } = req.body || {}
    const userOk = typeof username === 'string' && safeEqual(username, config.username)
    const passwordOk = typeof password === 'string' && safeEqual(password, config.password)
    if (!userOk || !passwordOk) {
      record.count += 1
      if (loginAttempts.size > 500) pruneAttempts()
      return res.status(401).json({
        error: `账号或密码错误。还可尝试 ${Math.max(0, LOGIN_MAX_ATTEMPTS - record.count)} 次。`
      })
    }

    loginAttempts.delete(clientKey)
    setSessionCookie(req, res, createSessionToken(config), SESSION_TTL_MS / 1000)
    res.json({ username: config.username })
  })

  router.post('/logout', (req, res) => {
    setSessionCookie(req, res, '', 0)
    res.json({ ok: true })
  })

  router.get('/deploy/status', requireAuth, (req, res) => {
    res.json(getDeployStatus(DEPLOY_ROOT))
  })

  router.post('/deploy', requireAuth, (req, res) => {
    try {
      res.status(202).json(startDeploy(DEPLOY_ROOT, RUNNER_PATH))
    } catch (err) {
      if (err.code === 'DEPLOY_RUNNING') {
        return res.status(409).json({ error: '已有发布任务正在进行，请等待完成。' })
      }
      console.error('启动发布失败:', err)
      res.status(500).json({ error: `启动发布失败：${err.message}` })
    }
  })

  router.post('/deploy/cancel', requireAuth, async (req, res) => {
    try {
      res.json(await cancelDeploy(DEPLOY_ROOT))
    } catch (err) {
      if (err.code === 'DEPLOY_RESTARTING') {
        return res.status(409).json({ error: '服务正在重启，无法取消。' })
      }
      if (err.code === 'NO_DEPLOY') {
        return res.status(409).json({ error: '没有可取消的发布任务。' })
      }
      console.error('取消发布失败:', err)
      res.status(500).json({ error: `取消发布失败：${err.message}` })
    }
  })

  app.use('/api/admin', router)
}
