import { useMemo, useState } from 'react'
import { analyzeXPathStability } from './smart-xpath'

export function XPathGateView() {
  const [gateXPath, setGateXPath] = useState("//div[@class='book-card active']/a[5]")
  const gateReport = useMemo(() => analyzeXPathStability(gateXPath), [gateXPath])

  return (
    <div className="fw2-subview fw2-xpath-gate-view" aria-label="XPath 稳定性静态闸门">
      <section className="fw2-pane">
        <div className="fw2-pane-head">
          <strong>XPath 跨页稳定性静态闸门（零 DOM 成本诊断与重写）</strong>
          <div className="fw2-inline">
            <button
              type="button"
              onClick={() => setGateXPath("//div[@class='book-card active']/a[5]")}
            >
              示例：多类名+固定下标
            </button>
            <button
              type="button"
              onClick={() => setGateXPath("//li[@data-sku='SKU-2026001']//span")}
            >
              示例：动态业务编码
            </button>
            <button
              type="button"
              onClick={() => setGateXPath("//div[dt[normalize-space()='出版社']]/dd")}
            >
              示例：KV 标签锚定
            </button>
            <button
              type="button"
              onClick={() =>
                setGateXPath("//div[@class='css-1dbjc4n flex px-4 book-card active']/h3")
              }
            >
              示例：CSS-in-JS 哈希与 Tailwind 类
            </button>
            <button
              type="button"
              onClick={() => setGateXPath("//a[normalize-space()='下一页']")}
            >
              示例：稳定翻页锚点
            </button>
          </div>
        </div>
        <div className="fw2-pane-body">
          <textarea
            aria-label="待检测 XPath"
            rows={3}
            value={gateXPath}
            onChange={e => setGateXPath(e.target.value)}
          />
          {gateReport.issues.length === 0 ? (
            <div className="fw2-issue" data-level="info">
              通过全部静态稳定性检查：无动态业务属性、无脆弱多类名等值、无固定叶下标 ✓
            </div>
          ) : (
            gateReport.issues.map((iss, idx) => (
              <div key={idx} className="fw2-issue" data-level={iss.level}>
                [{iss.code}] {iss.message}
              </div>
            ))
          )}

          {gateReport.rewrittenXPath && gateReport.rewrittenXPath !== gateXPath.trim() && (
            <div className="fw2-cand">
              <div className="fw2-cand-head">
                <strong>自动安全改写结果：</strong>
                <button
                  type="button"
                  onClick={() => setGateXPath(gateReport.rewrittenXPath)}
                >
                  替换输入框
                </button>
              </div>
              <div className="fw2-breadcrumb">{gateReport.rewrittenXPath}</div>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
