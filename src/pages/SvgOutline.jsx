import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { outlineSvg, parseSvg } from 'unstroke'

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="9" />
  <path d="M15.2 8.8l-1.9 4.5-4.5 1.9 1.9-4.5z" />
  <path d="M12 3v2M12 19v2M3 12h2M19 12h2" />
</svg>`

const MAX_FILE_SIZE = 5 * 1024 * 1024

const WARNING_TEXT = {
  'unsupported-element': '包含暂不支持轮廓化的元素（如文本、图片），已跳过。',
  dasharray: '虚线描边会按实线轮廓处理。',
  markers: '箭头等标记不会保留。',
  'clip-path': '裁剪路径或蒙版会被忽略。',
  filter: '滤镜效果会被忽略。',
  'vector-effect': '非缩放描边会按常规描边宽度处理。',
  opacity: '透明度不会保留，输出为不透明填充。',
  paint: '多种颜色或渐变会合并为单一填充色。'
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function normalizePaint(value) {
  const v = String(value || '').trim()
  const lower = v.toLowerCase().replace(/\s+/g, '')
  if (!v || lower === 'none' || lower === 'transparent') return { skip: true }
  if (
    lower === 'currentcolor' ||
    lower === 'inherit' ||
    lower.startsWith('url(') ||
    lower.startsWith('context-')
  ) {
    return { unresolved: true }
  }
  return { color: v.replace(/\s+/g, ' ').toLowerCase() }
}

// 所有图形只有一种颜色时保留原色，否则退回 currentColor。
function pickOutputFill(parsed) {
  const paints = new Set()
  for (const shape of parsed.shapes) {
    const { fill, stroke, strokeWidth } = shape.style
    const fillPaint = normalizePaint(fill)
    if (fillPaint.unresolved) return 'currentColor'
    if (fillPaint.color) paints.add(fillPaint.color)

    if (strokeWidth > 0) {
      const strokePaint = normalizePaint(stroke)
      if (strokePaint.unresolved) return 'currentColor'
      if (strokePaint.color) paints.add(strokePaint.color)
    }
  }
  return paints.size === 1 ? [...paints][0] : 'currentColor'
}

function uniqueWarnings(warnings) {
  const map = new Map()
  for (const warning of warnings) {
    if (!map.has(warning.code)) map.set(warning.code, warning)
  }
  return [...map.values()]
}

function formatOutlineError(err) {
  const message = err?.message || '未知错误'
  if (/No <svg> root element/i.test(message)) {
    return '未找到 <svg> 根元素，请检查 SVG 代码。'
  }
  if (/Unclosed tag/i.test(message)) {
    return `转换失败：SVG 代码中有未闭合的标签（${message.replace(/^Unclosed tag\s*/i, '')}）。`
  }
  return `转换失败：${message}`
}

function useSvgPreviewUrl(svg, delay = 0) {
  const [url, setUrl] = useState('')

  useEffect(() => {
    if (!svg) {
      setUrl('')
      return
    }

    let cancelled = false
    let objectUrl = ''
    const timer = window.setTimeout(() => {
      const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
      objectUrl = URL.createObjectURL(blob)
      if (cancelled) {
        URL.revokeObjectURL(objectUrl)
      } else {
        setUrl(objectUrl)
      }
    }, delay)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [svg, delay])

  return url
}

function SvgPreview({ title, svg, emptyText, sizeLabel, delay = 0 }) {
  const url = useSvgPreviewUrl(svg, delay)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [url])

  const ready = Boolean(svg && url && !failed)

  return (
    <div className="svg-preview-card">
      <div className="svg-preview-label">
        <span>{title}</span>
        {sizeLabel ? <span>{sizeLabel}</span> : null}
      </div>
      <div className="svg-preview-canvas">
        {ready ? (
          <img src={url} alt={`${title}预览`} onError={() => setFailed(true)} />
        ) : (
          <span className="svg-preview-empty">
            {svg && url ? 'SVG 无法预览，请检查代码是否完整' : emptyText}
          </span>
        )}
      </div>
    </div>
  )
}

export default function SvgOutline() {
  const [input, setInput] = useState('')
  const [uploadedName, setUploadedName] = useState('')
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [processing, setProcessing] = useState(false)
  const [dragging, setDragging] = useState(false)

  const dragDepthRef = useRef(0)
  const jobRef = useRef(0)
  const timerRef = useRef(null)

  useEffect(() => {
    return () => window.clearTimeout(timerRef.current)
  }, [])

  const inputBytes = useMemo(() => new Blob([input]).size, [input])
  const originalPreviewSvg = useMemo(
    () => (/<svg[\s>]/i.test(input) ? input.trim() : ''),
    [input]
  )

  const resetOutput = useCallback(() => {
    jobRef.current += 1
    setResult(null)
    setError('')
    setProcessing(false)
  }, [])

  const handleInputChange = e => {
    resetOutput()
    setInput(e.target.value)
  }

  const readSvgFile = async file => {
    if (!file) return
    const looksLikeSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)
    if (!looksLikeSvg) {
      setError('仅支持上传 .svg 文件。')
      return
    }
    if (file.size > MAX_FILE_SIZE) {
      setError('文件过大，最大支持 5 MB。')
      return
    }
    try {
      const text = await file.text()
      if (!/<svg[\s>]/i.test(text)) {
        setError('文件中未找到 <svg> 标签。')
        return
      }
      resetOutput()
      setInput(text)
      setUploadedName(file.name)
    } catch {
      setError('读取文件失败，请重试。')
    }
  }

  const handleFileChange = e => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) readSvgFile(file)
  }

  const handleLoadSample = () => {
    resetOutput()
    setInput(SAMPLE_SVG)
    setUploadedName('')
  }

  const isFileDrag = e => Array.from(e.dataTransfer?.types || []).includes('Files')

  const handleDragEnter = e => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    dragDepthRef.current += 1
    setDragging(true)
  }

  const handleDragOver = e => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }

  const handleDragLeave = () => {
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  const handleDrop = e => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    const file = e.dataTransfer?.files?.[0]
    if (file) {
      readSvgFile(file)
    } else {
      setError('未检测到文件。')
    }
  }

  const handleOutline = useCallback(() => {
    const source = input.trim()
    if (!source) {
      setError('请先输入或上传 SVG 代码。')
      return
    }
    if (!/<svg[\s>]/i.test(source)) {
      setResult(null)
      setError('未找到 <svg> 标签，请检查 SVG 代码是否完整。')
      return
    }

    const job = ++jobRef.current
    window.clearTimeout(timerRef.current)
    setError('')
    setResult(null)
    setProcessing(true)

    timerRef.current = window.setTimeout(() => {
      try {
        const warnings = []
        const onWarning = warning => warnings.push(warning)
        const parsed = parseSvg(source, { onWarning })
        const fill = pickOutputFill(parsed)
        const outlined = outlineSvg(source, { fill, onWarning })

        if (jobRef.current !== job) return

        if (!/<path\b[^>]*\sd="[^"]+"/.test(outlined)) {
          setResult(null)
          setError('没有可轮廓化的图形内容，请检查 SVG 是否包含路径、形状或描边（文本、图片等元素暂不支持）。')
          return
        }

        setResult({
          svg: outlined,
          fill,
          warnings: uniqueWarnings(warnings),
          inputBytes: new Blob([source]).size,
          outputBytes: new Blob([outlined]).size
        })
      } catch (err) {
        if (jobRef.current !== job) return
        setResult(null)
        setError(formatOutlineError(err))
      } finally {
        if (jobRef.current === job) setProcessing(false)
      }
    }, 30)
  }, [input])

  const handleDownload = () => {
    if (!result) return
    const base = uploadedName.replace(/\.svg$/i, '').trim()
    const filename = base ? `${base}-outlined.svg` : 'outlined.svg'
    const blob = new Blob([result.svg], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const handleEditorKeyDown = e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      handleOutline()
    }
  }

  return (
    <div className="svg-page">
      <div className="svg-head">
        <h1>SVG 描边转轮廓</h1>
        <p className="muted">
          粘贴或上传 SVG，将描边（stroke）转换为填充轮廓（outline），处理完成后可下载结果文件。
        </p>
      </div>

      <div className="svg-workspace">
        <section className="svg-panel">
          <div className="svg-panel-head">
            <h2>输入 SVG</h2>
            <div className="svg-panel-actions">
              <button type="button" className="btn small" onClick={handleLoadSample}>
                示例
              </button>
              <label className="btn small svg-upload-btn">
                上传 SVG
                <input
                  className="svg-file-input"
                  type="file"
                  accept=".svg,image/svg+xml"
                  onChange={handleFileChange}
                />
              </label>
            </div>
          </div>

          <div
            className="svg-editor-wrap"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <textarea
              className="svg-editor"
              value={input}
              onChange={handleInputChange}
              onKeyDown={handleEditorKeyDown}
              spellCheck={false}
              aria-label="SVG 代码"
              placeholder={'在此粘贴 SVG 代码，或上传、拖入 .svg 文件\n\n例如：\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">\n  <path d="M4 12h16" />\n</svg>'}
            />
            {dragging && <div className="svg-drop-mask">松开鼠标以导入 SVG 文件</div>}
          </div>

          {error && (
            <div className="error svg-error" role="alert">
              {error}
            </div>
          )}

          <div className="svg-panel-foot">
            <span className="svg-foot-info">
              {input.trim()
                ? `${uploadedName || 'SVG 代码'} · ${formatBytes(inputBytes)}`
                : '支持粘贴、上传或拖入 .svg 文件'}
            </span>
            <button
              type="button"
              className="btn primary"
              onClick={handleOutline}
              disabled={!input.trim() || processing}
              title="快捷键：⌘/Ctrl + Enter"
            >
              {processing ? '处理中…' : '描边转轮廓'}
            </button>
          </div>
        </section>

        <section className="svg-panel">
          <div className="svg-panel-head">
            <h2>预览与结果</h2>
            <button
              type="button"
              className="btn small primary"
              onClick={handleDownload}
              disabled={!result}
            >
              下载 SVG
            </button>
          </div>

          <div className="svg-preview-body">
            <div className="svg-preview-grid">
              <SvgPreview
                title="原始 SVG"
                svg={originalPreviewSvg}
                emptyText="输入或上传 SVG 后在此预览"
                sizeLabel={originalPreviewSvg ? formatBytes(inputBytes) : ''}
                delay={250}
              />
              <SvgPreview
                title="轮廓结果"
                svg={result?.svg || ''}
                emptyText="点击「描边转轮廓」后在此预览"
                sizeLabel={result ? formatBytes(result.outputBytes) : ''}
              />
            </div>

            {result && (
              <div className="svg-result-bar">
                <span className="svg-result-status">
                  <span className="svg-result-dot" />
                  描边已转为填充轮廓
                </span>
                <span className="svg-result-meta">
                  填充色 <code>{result.fill}</code>
                </span>
              </div>
            )}

            {result?.warnings?.length > 0 && (
              <div className="svg-warnings" role="status">
                <strong>转换提示</strong>
                <ul>
                  {result.warnings.map(warning => (
                    <li key={warning.code}>
                      {WARNING_TEXT[warning.code] || warning.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
