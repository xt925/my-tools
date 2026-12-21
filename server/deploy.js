import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export function getDeploySteps(env = process.env) {
  const pm2App = env.DEPLOY_PM2_APP || 'my-tools'
  return [
    { id: 'pull', label: '拉取代码', command: 'git pull --ff-only' },
    { id: 'install', label: '安装依赖', command: 'npm ci --include=dev' },
    { id: 'build', label: '构建前端', command: 'npm run build' },
    { id: 'restart', label: '重启服务', command: `pm2 restart ${pm2App}` }
  ]
}

export function getDeployPaths(rootDir) {
  const dir = path.join(rootDir, '.deploy')
  return {
    dir,
    statusFile: path.join(dir, 'status.json'),
    logFile: path.join(dir, 'deploy.log')
  }
}

export function readDeployStatus(rootDir) {
  try {
    const raw = fs.readFileSync(getDeployPaths(rootDir).statusFile, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function writeDeployStatus(rootDir, status) {
  const { dir, statusFile } = getDeployPaths(rootDir)
  fs.mkdirSync(dir, { recursive: true })
  status.updatedAt = Date.now()
  const tmp = `${statusFile}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2))
  fs.renameSync(tmp, statusFile)
}

export function appendDeployLog(rootDir, text) {
  const { dir, logFile } = getDeployPaths(rootDir)
  fs.mkdirSync(dir, { recursive: true })
  fs.appendFileSync(logFile, text)
}

function readLogTail(rootDir, maxBytes = 128 * 1024) {
  const { logFile } = getDeployPaths(rootDir)
  try {
    const buffer = fs.readFileSync(logFile)
    if (buffer.length <= maxBytes) return buffer.toString('utf8')
    return buffer.subarray(buffer.length - maxBytes).toString('utf8')
  } catch {
    return ''
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function markFailed(rootDir, status, reason) {
  const finishedAt = Date.now()
  const next = {
    ...status,
    state: 'failed',
    error: reason,
    finishedAt,
    steps: (status.steps || []).map(step =>
      step.state === 'running' ? { ...step, state: 'failed' } : step
    )
  }
  writeDeployStatus(rootDir, next)
  appendDeployLog(rootDir, `\n[deploy] ✗ ${reason}\n`)
  return next
}

function refreshStaleStatus(rootDir, status) {
  if (!status) return status
  const now = Date.now()
  if (status.state === 'running') {
    if (status.runnerPid) {
      if (!isPidAlive(status.runnerPid)) {
        return markFailed(rootDir, status, '发布进程已意外退出')
      }
    } else if (now - (status.startedAt || 0) > 15_000) {
      return markFailed(rootDir, status, '发布进程未能启动')
    }
  } else if (status.state === 'restarting' && now - (status.updatedAt || 0) > 60_000) {
    return markFailed(rootDir, status, '等待服务重启超时')
  }
  return status
}

function presentStatus(raw) {
  const states = new Map((raw.steps || []).map(step => [step.id, step.state]))
  return {
    id: raw.id,
    state: raw.state,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    updatedAt: raw.updatedAt,
    error: raw.error,
    steps: getDeploySteps().map(step => ({
      ...step,
      state: states.get(step.id) || 'pending'
    }))
  }
}

export function getDeployStatus(rootDir) {
  const status = refreshStaleStatus(rootDir, readDeployStatus(rootDir))
  return {
    status: status ? presentStatus(status) : null,
    steps: getDeploySteps().map(step => ({ ...step, state: 'pending' })),
    log: readLogTail(rootDir)
  }
}

// 服务重启后如果上次任务停在“重启服务”，说明发布已经完成。
export function reconcileDeployStatus(rootDir) {
  const status = readDeployStatus(rootDir)
  if (!status || status.state !== 'restarting') return
  const next = {
    ...status,
    state: 'success',
    error: null,
    finishedAt: Date.now(),
    steps: (status.steps || []).map(step =>
      step.id === 'restart' ? { ...step, state: 'success' } : step
    )
  }
  appendDeployLog(rootDir, '\n[deploy] 服务已重启，发布完成\n')
  writeDeployStatus(rootDir, next)
}

export function startDeploy(rootDir, runnerPath) {
  const current = refreshStaleStatus(rootDir, readDeployStatus(rootDir))
  if (current && (current.state === 'running' || current.state === 'restarting')) {
    const err = new Error('已有发布任务正在进行')
    err.code = 'DEPLOY_RUNNING'
    throw err
  }

  const { dir, logFile } = getDeployPaths(rootDir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(logFile, '')

  const jobId = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
  const status = {
    id: jobId,
    state: 'running',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    runnerPid: null,
    error: null,
    steps: getDeploySteps().map(step => ({ id: step.id, state: 'pending' }))
  }
  writeDeployStatus(rootDir, status)
  appendDeployLog(rootDir, `[deploy] 开始发布任务 ${jobId}（${rootDir}）\n`)

  const child = spawn(process.execPath, [runnerPath, rootDir, jobId], {
    cwd: rootDir,
    detached: true,
    stdio: 'ignore',
    env: process.env
  })
  child.unref()

  return getDeployStatus(rootDir)
}
