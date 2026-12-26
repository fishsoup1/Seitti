import './styleguide-specimen.css';
import { useEffect, useRef, useState } from 'react';
import { Plus, Settings, X } from 'lucide-react';
import { Badge, Button, Card, Dialog, EmptyState, IconButton } from './index';

type Appearance = 'light' | 'dark';
type ThemeId = 'opensilk' | 't3-code' | 't3-chat' | 'grove' | 'ocean' | 'ember' | 'iris';

const THEMES: Array<{ id: ThemeId; label: string }> = [
  { id: 'opensilk', label: 'Seitti 默认' },
  { id: 't3-code', label: 'T3 Code' },
  { id: 't3-chat', label: 'T3 Chat' },
  { id: 'grove', label: 'Grove' },
  { id: 'ocean', label: 'Ocean' },
  { id: 'ember', label: 'Ember' },
  { id: 'iris', label: 'Iris' },
];

const CONTRASTS = ['90', '95', '100', '105', '110', '115', '120'] as const;

const SWATCHES: Array<{ token: string; role: string }> = [
  { token: 'outer-frame', role: '窗体外框' },
  { token: 'rail-surface', role: '左侧边栏' },
  { token: 'subrail-surface', role: '二级侧栏' },
  { token: 'bg', role: '主画布' },
  { token: 'panel', role: '次级面板' },
  { token: 'card', role: '卡片表面' },
  { token: 'pop', role: '锚定浮层' },
  { token: 'glass-sheet', role: '弹窗实底' },
  { token: 'glass-well', role: '输入凹槽' },
  { token: 'glass-control', role: '控件默认底' },
  { token: 'glass-hover', role: '控件悬停底' },
  { token: 'glass-selected', role: '选中态底色' },
  { token: 'line', role: '常规边框' },
  { token: 'ink', role: '主标题文字' },
  { token: 'fg', role: '默认正文' },
  { token: 'muted', role: '次级说明' },
  { token: 'dim', role: '占位 / 禁用' },
  { token: 'primary', role: '主操作强调' },
  { token: 'ok', role: '成功 / 正常' },
  { token: 'warn', role: '警告 / 暂停' },
  { token: 'bad', role: '危险 / 错误' },
];

const TYPE_SCALES: Array<{ key: string; label: string; sample: string }> = [
  { key: 'hero', label: '--text-hero · 25px', sample: '今天想采集什么数据？' },
  { key: 'xl', label: '--text-xl · 20px', sample: '工作台概览与任务调度' },
  { key: 'lg', label: '--text-lg · 16px', sample: '任务中心与数据中心' },
  { key: 'md', label: '--text-md · 14px', sample: '分组标题与弹窗头部' },
  { key: 'base', label: '--text-base · 13px', sample: '默认正文与常规表单标签，保持清晰稳定的 1.55 行高。' },
  { key: 'sm', label: '--text-sm · 12px', sample: '次级说明文字、时间戳、表格表头与状态说明。' },
  { key: 'xs', label: '--text-xs · 11px', sample: '徽标、辅助角标与紧凑提示信息' },
  { key: 'mono', label: '--mono · 12px', sample: '//div[@class="item"]/a/@href  ·  12,480 rows' },
];

export function StyleguideSpecimen() {
  const [appearance, setAppearance] = useState<Appearance>('light');
  const [theme, setTheme] = useState<ThemeId>('opensilk');
  const [contrast, setContrast] = useState<(typeof CONTRASTS)[number]>('100');
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.resolvedAppearance = appearance;
    if (theme === 'opensilk') delete root.dataset.theme;
    else root.dataset.theme = theme;
    if (contrast === '100') delete root.dataset.contrast;
    else root.dataset.contrast = contrast;
  }, [appearance, theme, contrast]);

  return (
    <>
      <header className="os-spec-bar">
        <div className="os-spec-brand">
          <strong>Seitti 样式规范展厅 · v5.1</strong>
          <span>经典扁平实色工作台 · 实时切换外观、配色主题与对比度</span>
        </div>
        <div className="os-spec-controls">
          <label className="os-spec-control">
            <span>外观</span>
            <select
              aria-label="外观模式"
              value={appearance}
              onChange={(e) => setAppearance(e.target.value as Appearance)}
            >
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </label>
          <label className="os-spec-control">
            <span>配色</span>
            <select
              aria-label="配色主题"
              value={theme}
              onChange={(e) => setTheme(e.target.value as ThemeId)}
            >
              {THEMES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label className="os-spec-control">
            <span>对比度</span>
            <select
              aria-label="对比度档位"
              value={contrast}
              onChange={(e) => setContrast(e.target.value as (typeof CONTRASTS)[number])}
            >
              {CONTRASTS.map((level) => (
                <option key={level} value={level}>
                  {level}%
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>

      <main className="os-spec-shell">
        <section className="os-spec-section">
          <div className="os-spec-section-head">
            <h2>1. 核心语义令牌</h2>
            <span>唯一真源：web/theme-colors.css</span>
          </div>
          <div className="os-spec-swatches">
            {SWATCHES.map((item) => (
              <div className="os-spec-swatch" key={item.token}>
                <span className="os-spec-chip" data-token={item.token} aria-hidden="true" />
                <div className="os-spec-swatch-meta">
                  <code>--{item.token}</code>
                  <span>{item.role}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="os-spec-section">
          <div className="os-spec-section-head">
            <h2>2. 排版阶梯</h2>
            <span>--text-xs / sm / base / md / lg / xl / hero + --mono</span>
          </div>
          <div className="os-spec-type-list">
            {TYPE_SCALES.map((row) => (
              <div className="os-spec-type-row" key={row.key}>
                <span className="os-spec-type-meta">{row.label}</span>
                <p className="os-spec-type-sample" data-scale={row.key}>
                  {row.sample}
                </p>
              </div>
            ))}
          </div>
        </section>

        <section className="os-spec-section">
          <div className="os-spec-section-head">
            <h2>3. 行高与圆角节奏</h2>
            <span>8px 节奏与同心圆角（外 12 / 内 8）</span>
          </div>
          <div className="os-spec-grid-2">
            <Card title="行高档位">
              <div className="os-spec-scale-grid">
                {(['xs', 'sm', 'md', 'lg'] as const).map((h) => (
                  <div className="os-spec-ruler" key={h}>
                    <span className="os-spec-bar-unit" data-h={h} />
                    <span>--row-{h}</span>
                  </div>
                ))}
              </div>
            </Card>
            <Card title="圆角档位">
              <div className="os-spec-scale-grid">
                {(['xs', 'sm', 'rail', 'md', 'lg', 'pill'] as const).map((r) => (
                  <div className="os-spec-ruler" key={r}>
                    <span className="os-spec-bar-unit" data-r={r} />
                    <span>--radius-{r}</span>
                  </div>
                ))}
              </div>
            </Card>
          </div>
        </section>

        <section className="os-spec-section">
          <div className="os-spec-section-head">
            <h2>4. UI 原语组件（web/primitives）</h2>
            <span>@layer primitives · 零裸色 · 零内联 style</span>
          </div>
          <div className="os-spec-grid-2">
            <Card title="Button 按钮变体与尺寸">
              <div className="os-spec-row">
                <Button variant="primary">主操作</Button>
                <Button variant="secondary">次级操作</Button>
                <Button variant="ghost">轻操作</Button>
                <Button variant="danger">停止任务</Button>
                <Button disabled>禁用态</Button>
              </div>
              <div className="os-spec-row">
                <Button size="xs">紧凑 28px</Button>
                <Button size="sm">标准 32px</Button>
                <Button size="md">宽裕 40px</Button>
                <IconButton aria-label="新增" variant="secondary" size="xs">
                  <Plus />
                </IconButton>
                <IconButton aria-label="设置" variant="ghost" size="sm">
                  <Settings />
                </IconButton>
              </div>
            </Card>

            <Card title="Badge 状态徽标">
              <div className="os-spec-row">
                <Badge tone="neutral">默认</Badge>
                <Badge tone="brand" dot>
                  运行中
                </Badge>
                <Badge tone="ok" dot>
                  已完成
                </Badge>
                <Badge tone="warn" dot>
                  已暂停
                </Badge>
                <Badge tone="bad" dot>
                  异常
                </Badge>
              </div>
              <p className="os-spec-note">彩色只用于语义状态与主题强调色，其余界面统一走灰阶。</p>
            </Card>

            <Card
              title="Dialog 实色弹窗"
              actions={
                <Button variant="secondary" size="xs" onClick={() => dialogRef.current?.showModal()}>
                  打开预览弹窗
                </Button>
              }
            >
              <p className="os-spec-note">实色底 `--glass-sheet` + 1px `--glass-line` 描边，遮罩仅使用 `--overlay-scrim`，无投影无模糊。</p>
            </Card>

            <Card padding="none">
              <EmptyState
                title="暂无采集任务"
                description="点击「新建爬虫」创建第一个任务，或切换到 AI 采集直接描述目标。"
                actions={<Button variant="primary" size="xs">新建爬虫</Button>}
              />
            </Card>
          </div>
        </section>

        <section className="os-spec-section">
          <div className="os-spec-section-head">
            <h2>5. 基础表单控件</h2>
            <span>默认高度 32px（--row-sm），统一 --glass-well 凹槽底</span>
          </div>
          <Card>
            <div className="os-spec-form">
              <label className="os-spec-field">
                <span>目标地址</span>
                <input type="text" defaultValue="https://example.com/list" />
              </label>
              <label className="os-spec-field">
                <span>采集引擎</span>
                <select defaultValue="auto">
                  <option value="auto">自动选择</option>
                  <option value="scrapy">Scrapy 并发</option>
                  <option value="browser">浏览器渲染</option>
                </select>
              </label>
              <label className="os-spec-field">
                <span>禁用态输入框</span>
                <input type="text" value="只读或禁用示例" disabled readOnly />
              </label>
              <label className="os-spec-field">
                <span>规则说明</span>
                <textarea defaultValue="所有表单控件保持 1px 描边与聚焦边框切换。" />
              </label>
            </div>
          </Card>
        </section>
      </main>

      <Dialog
        ref={dialogRef}
        title="实色弹窗预览"
        headerActions={
          <IconButton aria-label="关闭弹窗" size="xs" onClick={() => dialogRef.current?.close()}>
            <X />
          </IconButton>
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => dialogRef.current?.close()}>
              取消
            </Button>
            <Button variant="primary" onClick={() => dialogRef.current?.close()}>
              确认
            </Button>
          </>
        }
      >
        <p className="os-spec-note">
          当前弹窗使用 `web/primitives` 的 `Dialog` 原语，遵循 L2 实色浮层规范：无外阴影、无 `backdrop-filter`，按 Esc 或点击按钮关闭。
        </p>
      </Dialog>
    </>
  );
}
