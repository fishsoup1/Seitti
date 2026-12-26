import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { RuntimeEnvironmentSettingsPanel } from './RuntimeEnvironmentSettingsPanel'
import type { RuntimeEnvironmentApi } from './runtime-environments'

export type RuntimePanelToast = (message: string, error?: boolean) => void

export type RuntimePanelController = {
  show(onToast?: RuntimePanelToast): void
  clear(): void
  dispose(): void
}

export type RuntimeRouteElements = {
  tab: HTMLElement | null
  section: HTMLElement | null
}

/**
 * 把运行环境设置面板挂载到设置模态中由原导航控制的宿主节点；只在路由激活时创建 React root，
 * 离开分组时清空渲染，关闭模态时释放 root。测试可独立导入本模块验证真实组件与路由状态。
 */
export function createRuntimePanelController(host: HTMLElement, api: RuntimeEnvironmentApi): RuntimePanelController {
  let root: Root | null = null
  return {
    show(onToast) {
      if (!root) root = createRoot(host)
      root.render(createElement(RuntimeEnvironmentSettingsPanel, { api, onToast }))
    },
    clear() {
      root?.render(null)
    },
    dispose() {
      if (!root) return
      root.unmount()
      root = null
    },
  }
}

export function applyRuntimeSettingsRoute(
  active: boolean,
  elements: RuntimeRouteElements,
  panel: RuntimePanelController | null,
  onToast?: RuntimePanelToast,
): void {
  elements.tab?.setAttribute('aria-pressed', String(active))
  if (elements.section) elements.section.hidden = !active
  if (active) panel?.show(onToast)
  else panel?.clear()
}