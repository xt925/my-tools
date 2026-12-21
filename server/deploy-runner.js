import { spawn } from 'node:child_process'
import {
  appendDeployLog,
  getDeploySteps,
  killProcessGroup,
  readDeployStatus,
  writeDeployStatus
} from './deploy.js'

const [rootDir, jobId] = process.argv.slice(2)
const pm2App = process.env.DEPLOY_PM2_APP || 'my-tools'

const COMMANDS = {
  pull: ['git', ['pull', '--ff-only']],
  install: ['npm', ['ci', '--include=dev']],
  build: ['npm', ['run', 'build']],
  restart: ['pm2', ['restart', pm2App]]
}

const TIMEOUT_DEFAULTS = {
  pull: 60,
  install: 300,
  build: 300,
  restart: 60
}

let status = null
let activeChild = null
let stopping = false

function log(text) {
  appendDeployLog(rootDir, text)
}

function getTimeoutSeconds(stepId) {
  const value = Number(process.env[`DEPLOY_${stepId.toUpperCase()}_TIMEOUT_SECONDS`])
  if (Number.isFinite(value) && value > 0) return value
  return TIMEOUT_DEFAULTS[stepId] || 60
}

function setActiveChild(pid) {
  if (!status || status.id !== jobId) return
  status.activeChildPid = pid || null
  writeDeployStatus(rootDir, status)
}

function runCommand(step, timeoutSeconds) {
  return new Promise((resolve, reject) => {
    const [command, args] = COMMANDS[step.id]
    const display = [command, ...args].join(' ')
    log(`$ ${display}\n`)

    const env = { ...process.env }
    if (step.id === 'pull') env.GIT_TERMINAL_PROMPT = '0'

    const child = spawn(command, args, {
      cwd: rootDir,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    activeChild = child
    setActiveChild(child.pid)

    let timedOut = false
    let killTimer = null
    const timeoutMs = timeoutSeconds * 1000
    const timer = setTimeout(() => {
      timedOut = true
      log(`\n[deploy] 命令执行超时（${timeoutSeconds} 秒），正在终止…\n`)
      killProcessGroup(child.pid, 'SIGTERM')
      killTimer = setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 1000)
    }, timeoutMs)

    child.stdout.on('data', chunk => log(chunk.toString()))
    child.stderr.on('data', chunk => log(chunk.toString()))

    const finish = () => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (activeChild === child) activeChild = null
    }

    child.on('error', err => {
      finish()
      if (!stopping) setActiveChild(null)
      reject(new Error(`${display} 启动失败：${err.message}`))
    })

    child.on('close', code => {
      finish()
      if (stopping) {
        reject(new Error('发布已取消'))
        return
      }
      setActiveChild(null)
      if (timedOut) {
        reject(new Error(`${display} 执行超时（${timeoutSeconds} 秒）`))
      } else if (code === 0) {
        resolve()
      } else {
        reject(new Error(`${display} 退出码 ${code ?? 'unknown'}`))
      }
    })
  })
}

function fail(stepId, message) {
  if (!status || status.id !== jobId) return
  status = {
    ...status,
    state: 'failed',
    error: message,
    finishedAt: Date.now(),
    activeChildPid: null,
    steps: status.steps.map(step =>
      step.id === stepId || (!stepId && step.state === 'running')
        ? { ...step, state: 'failed' }
        : step
    )
  }
  writeDeployStatus(rootDir, status)
  log(`[deploy] ✗ ${message}\n`)
}

function installSignalHandlers() {
  process.on('SIGTERM', () => {
    if (stopping) return
    stopping = true
    const childPid = activeChild?.pid
    if (childPid) killProcessGroup(childPid, 'SIGTERM')

    try {
      const latest = readDeployStatus(rootDir)
      if (latest && latest.id === jobId && latest.state === 'running') {
        const next = {
          ...latest,
          state: 'cancelled',
          error: '发布已取消',
          finishedAt: Date.now(),
          steps: (latest.steps || []).map(step =>
            step.state === 'running' ? { ...step, state: 'cancelled' } : step
          )
        }
        writeDeployStatus(rootDir, next)
        log('\n[deploy] ✗ 发布已取消\n')
      }
    } catch {
      // 忽略状态写入失败
    }

    setTimeout(() => {
      if (childPid) killProcessGroup(childPid, 'SIGKILL')
      try {
        const latest = readDeployStatus(rootDir)
        if (latest && latest.id === jobId) {
          latest.activeChildPid = null
          writeDeployStatus(rootDir, latest)
        }
      } catch {
        // 忽略状态写入失败
      }
      process.exit(0)
    }, 600)
  })
}

async function main() {
  const loaded = readDeployStatus(rootDir)
  if (!rootDir || !jobId || !loaded || loaded.id !== jobId || loaded.state !== 'running') {
    log('\n[deploy] ✗ 发布任务已失效或被取消，无法继续\n')
    process.exitCode = 1
    return
  }

  status = loaded
  status.runnerPid = process.pid
  status.activeChildPid = null
  writeDeployStatus(rootDir, status)
  installSignalHandlers()

  for (const step of getDeploySteps()) {
    if (stopping) return
    const timeoutSeconds = getTimeoutSeconds(step.id)

    status.steps = status.steps.map(item =>
      item.id === step.id ? { ...item, state: 'running' } : item
    )
    if (step.id === 'restart') {
      // 重启会把当前服务进程替换掉，先落盘状态，服务重启后据此判定完成。
      status.state = 'restarting'
    }
    writeDeployStatus(rootDir, status)
    log(`\n[deploy] ▶ ${step.label}（${step.command}，超时 ${timeoutSeconds} 秒）\n`)

    try {
      await runCommand(step, timeoutSeconds)
    } catch (err) {
      if (stopping) return
      fail(step.id, `${step.label}失败：${err.message}`)
      process.exitCode = 1
      return
    }

    if (stopping) return
    status.steps = status.steps.map(item =>
      item.id === step.id ? { ...item, state: 'success' } : item
    )
    writeDeployStatus(rootDir, status)
    log(`[deploy] ✓ ${step.label}完成\n`)
  }

  if (stopping) return
  status.state = 'success'
  status.error = null
  status.finishedAt = Date.now()
  status.activeChildPid = null
  writeDeployStatus(rootDir, status)
  log('\n[deploy] ✓ 发布完成\n')
}

main().catch(err => {
  if (stopping) return
  try {
    const stepId = status?.steps?.find(step => step.state === 'running')?.id
    fail(stepId, `发布失败：${err.message}`)
  } catch {
    log(`\n[deploy] ✗ 发布失败：${err.message}\n`)
  }
  process.exitCode = 1
})
