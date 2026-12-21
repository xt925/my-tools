import { spawn } from 'node:child_process'
import {
  appendDeployLog,
  getDeploySteps,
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

function log(text) {
  appendDeployLog(rootDir, text)
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const display = [command, ...args].join(' ')
    log(`$ ${display}\n`)

    const child = spawn(command, args, {
      cwd: rootDir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stdout.on('data', chunk => log(chunk.toString()))
    child.stderr.on('data', chunk => log(chunk.toString()))
    child.on('error', err => reject(new Error(`${display} 启动失败：${err.message}`)))
    child.on('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`${display} 退出码 ${code ?? 'unknown'}`))
    })
  })
}

function fail(status, stepId, message) {
  const finishedAt = Date.now()
  const next = {
    ...status,
    state: 'failed',
    error: message,
    finishedAt,
    steps: status.steps.map(step =>
      step.id === stepId || (!stepId && step.state === 'running')
        ? { ...step, state: 'failed' }
        : step
    )
  }
  writeDeployStatus(rootDir, next)
  log(`[deploy] ✗ ${message}\n`)
}

async function main() {
  let status = readDeployStatus(rootDir)
  if (!rootDir || !jobId || !status || status.id !== jobId) {
    log('\n[deploy] ✗ 发布任务状态丢失，无法继续\n')
    process.exitCode = 1
    return
  }

  status.runnerPid = process.pid
  writeDeployStatus(rootDir, status)

  for (const step of getDeploySteps()) {
    status.steps = status.steps.map(item =>
      item.id === step.id ? { ...item, state: 'running' } : item
    )
    if (step.id === 'restart') {
      // 重启会把当前服务进程替换掉，先落盘状态，服务重启后据此判定完成。
      status.state = 'restarting'
    }
    writeDeployStatus(rootDir, status)
    log(`\n[deploy] ▶ ${step.label}（${step.command}）\n`)

    try {
      const [command, args] = COMMANDS[step.id]
      await runCommand(command, args)
    } catch (err) {
      fail(status, step.id, `${step.label}失败：${err.message}`)
      process.exitCode = 1
      return
    }

    status.steps = status.steps.map(item =>
      item.id === step.id ? { ...item, state: 'success' } : item
    )
    writeDeployStatus(rootDir, status)
    log(`[deploy] ✓ ${step.label}完成\n`)
  }

  status.state = 'success'
  status.error = null
  status.finishedAt = Date.now()
  writeDeployStatus(rootDir, status)
  log('\n[deploy] ✓ 发布完成\n')
}

main().catch(err => {
  try {
    const status = readDeployStatus(rootDir)
    if (status && status.id === jobId) {
      fail(status, status.steps?.find(step => step.state === 'running')?.id, `发布失败：${err.message}`)
    } else {
      log(`\n[deploy] ✗ 发布失败：${err.message}\n`)
    }
  } catch {
    // 忽略日志写入失败
  }
  process.exitCode = 1
})
