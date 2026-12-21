import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'

const STATE_LABEL = {
  idle: '待发布',
  running: '发布中',
  restarting: '重启服务中',
  success: '发布成功',
  failed: '发布失败',
  cancelled: '已取消'
}

const STEP_STATE_LABEL = {
  pending: '等待中',
  running: '执行中',
  success: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

function formatTime(ms) {
  if (!ms) return ''
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function formatDuration(start, end) {
  if (!start || !end) return ''
  const seconds = Math.max(0, (end - start) / 1000)
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`
  return `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`
}

function StepIcon({ state, index }) {
  if (state === 'running') {
    return <span className="admin-spinner" aria-hidden="true" />
  }
  if (state === 'success') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M3.5 8.5l3 3 6-7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (state === 'failed') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M4 4l8 8M12 4l-8 8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (state === 'cancelled') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M4 8h8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  return index + 1
}

export default function AdminDeploy() {
  const [session, setSession] = useState({
    loading: true,
    configured: true,
    authenticated: false,
    username: ''
  })
  const [credentials, setCredentials] = useState({ username: '', password: '' })
  const [loginError, setLoginError] = useState('')
  const [loggingIn, setLoggingIn] = useState(false)

  const [job, setJob] = useState(null)
  const [actionError, setActionError] = useState('')
  const [pollError, setPollError] = useState('')
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const logRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    fetch('/api/admin/session', { credentials: 'same-origin', cache: 'no-store' })
      .then(res => res.json().then(data => ({ ok: res.ok, data })))
      .then(({ ok, data }) => {
        if (cancelled) return
        if (!ok) {
          setLoginError(data.error || '获取登录状态失败。')
        }
        setSession({
          loading: false,
          configured: Boolean(data.configured),
          authenticated: Boolean(data.authenticated),
          username: data.username || ''
        })
      })
      .catch(() => {
        if (cancelled) return
        setSession({ loading: false, configured: true, authenticated: false, username: '' })
        setLoginError('无法连接后台服务，请刷新页面重试。')
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!session.authenticated) return
    let cancelled = false
    let timer = null

    const poll = async () => {
      let delay = 2000
      try {
        const res = await fetch('/api/admin/deploy/status', {
          credentials: 'same-origin',
          cache: 'no-store'
        })
        const data = await res.json().catch(() => ({}))
        if (res.status === 401) {
          if (!cancelled) {
            setSession(prev => ({ ...prev, authenticated: false, username: '' }))
            setLoginError('登录已过期，请重新登录。')
          }
          return
        }
        if (!res.ok) {
          const err = new Error(data.error || '获取发布状态失败')
          err.httpError = true
          throw err
        }
        if (cancelled) return
        setJob(data)
        setPollError('')
        const state = data.status?.state
        delay = state === 'running' || state === 'restarting' ? 800 : 2500
      } catch (err) {
        if (cancelled) return
        setPollError(err.httpError ? err.message : '服务暂时不可用，正在重试…')
        delay = 1500
      }
      if (!cancelled) timer = window.setTimeout(poll, delay)
    }

    poll()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [session.authenticated])

  const status = job?.status || null
  const steps = status?.steps || job?.steps || []
  const state = status?.state || 'idle'
  const inFlight = state === 'running' || state === 'restarting'
  const logText = job?.log || ''

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logText, status?.id])

  const handleLogin = async e => {
    e.preventDefault()
    if (loggingIn) return
    setLoggingIn(true)
    setLoginError('')
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials)
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setLoginError(data.error || `登录失败（${res.status}）`)
        return
      }
      setCredentials({ username: '', password: '' })
      setJob(null)
      setActionError('')
      setPollError('')
      setSession({
        loading: false,
        configured: true,
        authenticated: true,
        username: data.username || credentials.username
      })
    } catch {
      setLoginError('网络错误，请重试。')
    } finally {
      setLoggingIn(false)
    }
  }

  const handleLogout = async () => {
    try {
      await fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' })
    } catch {
      // 忽略退出请求失败，前端仍清除登录态
    }
    setJob(null)
    setActionError('')
    setPollError('')
    setLoginError('')
    setCancelling(false)
    setSession(prev => ({ ...prev, authenticated: false, username: '' }))
  }

  const handleDeploy = async () => {
    if (starting || inFlight || cancelling) return
    setStarting(true)
    setActionError('')
    try {
      const res = await fetch('/api/admin/deploy', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 401) {
        setSession(prev => ({ ...prev, authenticated: false, username: '' }))
        setLoginError('登录已过期，请重新登录。')
        return
      }
      if (!res.ok) {
        setActionError(data.error || `启动发布失败（${res.status}）`)
        return
      }
      setJob(data)
      setPollError('')
    } catch {
      setActionError('网络错误，请检查服务是否可用后重试。')
    } finally {
      setStarting(false)
    }
  }

  const handleCancel = async () => {
    if (cancelling) return
    setCancelling(true)
    setActionError('')
    try {
      const res = await fetch('/api/admin/deploy/cancel', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 401) {
        setSession(prev => ({ ...prev, authenticated: false, username: '' }))
        setLoginError('登录已过期，请重新登录。')
        return
      }
      if (!res.ok) {
        setActionError(data.error || `取消发布失败（${res.status}）`)
        return
      }
      setJob(data)
      setPollError('')
    } catch {
      setActionError('网络错误，请检查服务是否可用后重试。')
    } finally {
      setCancelling(false)
    }
  }

  if (session.loading) {
    return (
      <div className="admin-page admin-page-center">
        <span className="muted">加载中…</span>
      </div>
    )
  }

  if (!session.authenticated) {
    return (
      <div className="admin-page admin-page-center">
        <div className="admin-login">
          <h1>部署后台</h1>
          <p className="muted">登录后可一键拉取代码、构建前端并重启线上服务。</p>

          {!session.configured && (
            <div className="admin-notice">
              后台尚未配置管理员账号。请在服务器项目根目录创建 <code>.admin.json</code>
              ，或设置环境变量 <code>ADMIN_USERNAME</code> 与 <code>ADMIN_PASSWORD</code>。
            </div>
          )}

          <form className="admin-form" onSubmit={handleLogin}>
            <label>
              账号
              <input
                type="text"
                name="username"
                value={credentials.username}
                onChange={e => setCredentials(prev => ({ ...prev, username: e.target.value }))}
                autoComplete="username"
                disabled={!session.configured || loggingIn}
                autoFocus
              />
            </label>
            <label>
              密码
              <input
                type="password"
                name="password"
                value={credentials.password}
                onChange={e => setCredentials(prev => ({ ...prev, password: e.target.value }))}
                autoComplete="current-password"
                disabled={!session.configured || loggingIn}
              />
            </label>
            {loginError && (
              <div className="error" role="alert">
                {loginError}
              </div>
            )}
            <button
              type="submit"
              className="btn primary admin-submit"
              disabled={
                !session.configured ||
                loggingIn ||
                !credentials.username ||
                !credentials.password
              }
            >
              {loggingIn ? '登录中…' : '登录'}
            </button>
          </form>

          <div className="admin-back">
            <Link to="/">← 返回首页</Link>
          </div>
        </div>
      </div>
    )
  }

  const metaParts = []
  if (status?.finishedAt) metaParts.push(formatTime(status.finishedAt))
  if (status?.startedAt && status?.finishedAt) {
    metaParts.push(`耗时 ${formatDuration(status.startedAt, status.finishedAt)}`)
  }

  let description = '将依次执行以上步骤，发布完成后服务会自动重启。'
  if (state === 'running') {
    description = '正在执行发布流程，如长时间无响应可取消后重新尝试。'
  } else if (state === 'restarting') {
    description = '正在重启服务，页面会自动重连并更新结果。'
  } else if (state === 'success') {
    description = `上次发布成功${metaParts.length ? ` · ${metaParts.join(' · ')}` : ''}`
  } else if (state === 'failed') {
    description = `上次发布失败${metaParts.length ? ` · ${metaParts.join(' · ')}` : ''}，可重试发布。`
  } else if (state === 'cancelled') {
    description = `上次发布已取消${metaParts.length ? ` · ${metaParts.join(' · ')}` : ''}，可重新尝试。`
  }

  const deployLabel =
    state === 'failed' || state === 'cancelled'
      ? '重试发布'
      : state === 'success'
        ? '再次发布'
        : '开始发布'

  return (
    <div className="admin-page">
      <div className="admin-head">
        <div>
          <h1>部署后台</h1>
          <p className="muted">线上发布：拉取最新代码、安装依赖、构建前端并重启服务。</p>
        </div>
        <div className="admin-account">
          <span className="admin-user">{session.username}</span>
          <Link to="/" className="btn small">
            返回首页
          </Link>
          <button type="button" className="btn small" onClick={handleLogout}>
            退出
          </button>
        </div>
      </div>

      <section className="admin-action-card">
        <div className="admin-action-info">
          <div className="admin-action-title">
            <h2>线上发布</h2>
            <span className={`admin-badge-state ${state}`}>{STATE_LABEL[state]}</span>
          </div>
          <p className="muted">{description}</p>
        </div>
        <div className="admin-actions">
          {state === 'running' && (
            <button
              type="button"
              className="btn danger admin-cancel-btn"
              onClick={handleCancel}
              disabled={cancelling}
            >
              {cancelling ? '取消中…' : '取消发布'}
            </button>
          )}
          <button
            type="button"
            className="btn primary admin-deploy-btn"
            onClick={handleDeploy}
            disabled={inFlight || starting || cancelling}
          >
            {inFlight ? '发布中…' : starting ? '正在启动…' : deployLabel}
          </button>
        </div>
      </section>

      {status?.state === 'failed' && status.error && (
        <div className="error admin-alert" role="alert">
          {status.error}
        </div>
      )}
      {actionError && (
        <div className="error admin-alert" role="alert">
          {actionError}
        </div>
      )}
      {pollError && (
        <div className="admin-notice" role="status">
          {pollError}
        </div>
      )}

      <section className="admin-card">
        <div className="admin-card-head">
          <h2>执行步骤</h2>
        </div>
        {steps.length > 0 ? (
          <ol className="admin-steps">
            {steps.map((step, index) => (
              <li key={step.id} className={`admin-step ${step.state}`}>
                <div className="admin-step-top">
                  <span className="admin-step-icon">
                    <StepIcon state={step.state} index={index} />
                  </span>
                  <span className="admin-step-state">{STEP_STATE_LABEL[step.state] || step.state}</span>
                </div>
                <div>
                  <div className="admin-step-name">{step.label}</div>
                  <code className="admin-step-cmd">{step.command}</code>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <div className="admin-steps-empty">正在加载步骤…</div>
        )}
      </section>

      <section className="admin-card">
        <div className="admin-card-head">
          <h2>运行日志</h2>
          {status?.id && <span className="muted admin-log-meta">任务 {status.id}</span>}
        </div>
        {logText ? (
          <pre ref={logRef} className="admin-log">
            {logText}
          </pre>
        ) : (
          <div className="admin-log-empty">
            暂无日志，点击「开始发布」后会在这里实时显示输出。
          </div>
        )}
      </section>
    </div>
  )
}
