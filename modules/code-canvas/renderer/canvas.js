(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_FOCUS_NODES = 48;
  const FOCUS_THRESHOLD = 120;
  const LOCATE_VIEW_MS = 220;
  const LOCATE_HINT_FALLBACK_MS = 520;
  let instanceSeq = 0;

  const CATEGORY_LABELS = {
    entry: '入口',
    function: '函数',
    request: '请求',
    memory: '写入内存',
    yield: '产出数据',
    persist: '持久化写入',
    action: 'Playwright 动作',
    unknown: '未知目标',
    other: '未知类型'
  };

  const CERTAINTY_LABELS = {
    definite: '确定',
    conditional: '条件',
    possible: '可能',
    unknown: '未知'
  };

  const STEP_KIND_LABELS = {
    for: '循环 for',
    while: '循环 while',
    if: '条件 if',
    elif: '条件 elif',
    else: '分支 else',
    continue: 'continue',
    break: 'break',
    return: '返回 return',
    raise: '抛出 raise',
    statement: '语句',
    memory_write: '写入内存',
    yield_item: '产出数据',
    persistence_write: '持久化写入',
    browser_navigation: '页面导航',
    dom_read: '读取页面数据',
    browser_return: '返回提取结果',
    source_order: '源码顺序'
  };

  const FLOW_EDGE_LABELS = {
    true: '条件成立',
    false: '条件不成立',
    next: '下一步',
    repeat: '回到循环判断',
    loop: '进入循环体',
    continue: '继续循环',
    break: '跳出循环',
    source_order: '源码顺序',
    memory_write: '写入内存',
    yield_item: '产出数据',
    persistence_write: '持久化写入',
    browser_navigation: '页面导航',
    dom_read: '读取页面数据',
    browser_return: '返回提取结果'
  };

  const FLOW_EDGE_TIPS = {
    loop: '进入循环体',
    repeat: '回到循环判断',
    source_order: '源码顺序（不是运行顺序）',
    memory_write: '写入内存（不声称入库）',
    yield_item: '产出数据（不表示已入库/已写磁盘）',
    persistence_write: '代码中的持久化写入（静态代码意图；未执行）',
    browser_navigation: '页面导航',
    dom_read: '读取页面数据',
    browser_return: '返回提取结果（不表示入库）'
  };

  const DRISSION_STEP_KIND_LABELS = {
    browser_navigation: 'DrissionPage 页面导航',
    dom_read: 'DrissionPage 读取页面数据',
    browser_return: 'DrissionPage 返回提取结果',
    yield_item: 'DrissionPage 产出数据'
  };

  const DRISSION_FLOW_EDGE_LABELS = {
    browser_navigation: 'DrissionPage 页面导航',
    dom_read: 'DrissionPage 读取页面数据',
    browser_return: 'DrissionPage 返回提取结果',
    yield_item: 'DrissionPage 产出数据'
  };

  const DRISSION_FLOW_EDGE_TIPS = {
    browser_navigation: 'DrissionPage 页面导航（静态动作）',
    dom_read: 'DrissionPage 读取页面数据（静态动作）',
    browser_return: 'DrissionPage 返回提取结果（不表示入库）',
    yield_item: 'DrissionPage 产出数据（不表示已入库/已写磁盘）'
  };

  const SEMANTIC_NODE_KINDS = {
    yield_item: {
      category: 'yield',
      typeLabel: '产出数据',
      kicker: '产出数据',
      badge: '产出数据',
      badgeTone: 'memory',
      semantic: '产出数据（不表示已入库/已写磁盘）',
      cardLine: '不表示已入库/已写磁盘'
    },
    persistence_write: {
      category: 'persist',
      typeLabel: '持久化写入',
      kicker: '持久化写入',
      badge: '静态意图',
      badgeTone: 'memory',
      semantic: '代码中的持久化写入（静态代码意图；未执行）',
      cardLine: '静态代码意图；未执行'
    },
    browser_navigation: {
      category: 'action',
      typeLabel: '页面导航',
      kicker: '页面导航',
      badge: '页面导航',
      badgeTone: 'neutral',
      semantic: '页面导航',
      cardLine: ''
    },
    dom_read: {
      category: 'action',
      typeLabel: '读取页面数据',
      kicker: '读取页面数据',
      badge: '读取页面数据',
      badgeTone: 'neutral',
      semantic: '读取页面数据',
      cardLine: ''
    },
    browser_return: {
      category: 'action',
      typeLabel: '返回提取结果',
      kicker: '返回提取结果',
      badge: '提取结果',
      badgeTone: 'neutral',
      semantic: '返回提取结果（不表示入库）',
      cardLine: '不表示入库'
    }
  };

  const PLAYWRIGHT_NODE_KINDS = new Set(['browser_navigation', 'dom_read', 'browser_return']);

  // 仅接受精确 provenance：普通同步 Playwright 与 DrissionPage 保持既有来源；
  // 异步 Playwright 规则由 accepted static semantic IR 以 static-ast 来源发出。
  const PLAYWRIGHT_PROVENANCE_SOURCE = 'playwright-ir';
  const PLAYWRIGHT_ASYNC_PROVENANCE_SOURCE = 'static-ast';
  const PLAYWRIGHT_SYNC_FUNCTION_RULES = new Set(['playwright_sync_function']);
  const PLAYWRIGHT_ASYNC_FUNCTION_RULES = new Set(['playwright_async_function']);
  const PLAYWRIGHT_ASYNC_ACTION_RULES = new Set(['playwright_async_flow']);
  const PLAYWRIGHT_ASYNC_SOURCE_ORDER_RULES = new Set(['playwright_async_source_order']);
  const PLAYWRIGHT_ACTION_RULES_BY_KIND = {
    browser_navigation: new Set(['playwright-navigation', 'playwright_sync_flow', 'playwright_async_flow']),
    dom_read: new Set(['playwright-dom-read', 'playwright_sync_flow', 'playwright_async_flow']),
    browser_return: new Set(['playwright-return', 'playwright_sync_flow', 'playwright_async_flow']),
    yield_item: new Set(['playwright_sync_flow', 'playwright_async_flow'])
  };
  const PLAYWRIGHT_ASYNC_FUNCTION_LABEL = 'Playwright 异步函数';
  const PLAYWRIGHT_ASYNC_AWAIT_NOTE = 'await 表示代码等待该调用，不表示运行完成，也不能推断 asyncio.gather 或任务的触发顺序。';
  const PLAYWRIGHT_ASYNC_SEMANTIC_NOTE = PLAYWRIGHT_ASYNC_FUNCTION_LABEL + '：' + PLAYWRIGHT_ASYNC_AWAIT_NOTE;

  // DrissionPage 同步分析沿用既有节点种类，只按 provenance 规则切换语义标签。
  const DRISSION_NODE_KINDS = {
    browser_navigation: {
      category: 'action',
      typeLabel: 'DrissionPage 页面导航',
      kicker: 'DrissionPage 页面导航',
      badge: 'DrissionPage',
      badgeTone: 'neutral',
      semantic: 'DrissionPage 页面导航（静态动作）',
      cardLine: '',
      framework: 'DrissionPage'
    },
    dom_read: {
      category: 'action',
      typeLabel: 'DrissionPage 读取页面数据',
      kicker: 'DrissionPage 读取页面数据',
      badge: 'DrissionPage',
      badgeTone: 'neutral',
      semantic: 'DrissionPage 读取页面数据（静态动作）',
      cardLine: '',
      framework: 'DrissionPage'
    },
    browser_return: {
      category: 'action',
      typeLabel: 'DrissionPage 返回提取结果',
      kicker: 'DrissionPage 返回提取结果',
      badge: 'DrissionPage',
      badgeTone: 'neutral',
      semantic: 'DrissionPage 返回提取结果（不表示入库）',
      cardLine: '不表示入库',
      framework: 'DrissionPage'
    },
    yield_item: {
      category: 'yield',
      typeLabel: 'DrissionPage 产出数据',
      kicker: 'DrissionPage 产出数据',
      badge: 'DrissionPage',
      badgeTone: 'memory',
      semantic: 'DrissionPage 产出数据（不表示已入库/已写磁盘）',
      cardLine: '不表示已入库/已写磁盘',
      framework: 'DrissionPage'
    }
  };

  const DRISSION_RULES = new Set([
    'drission_sync_function', 'drission_sync_module', 'drission_sync_main',
    'drission_sync_flow', 'drission_sync_source_order'
  ]);

  const BROWSER_SCRIPT_RULES = {
    playwright_sync_module: {
      typeLabel: '模块脚本',
      kicker: '模块脚本',
      badge: '模块脚本',
      badgeTone: 'neutral',
      semantic: '代码定义中的静态入口，仅符合条件可能到达',
      cardLine: '仅符合条件可能到达'
    },
    playwright_sync_main: {
      typeLabel: '直接启动块',
      kicker: '直接启动块',
      badge: '直接启动块',
      badgeTone: 'neutral',
      semantic: '代码定义中的静态入口，仅符合条件可能到达',
      cardLine: '仅符合条件可能到达'
    }
  };

  const DRISSION_SCRIPT_RULES = {
    drission_sync_module: {
      typeLabel: 'DrissionPage 脚本 · <module>',
      kicker: 'DrissionPage · <module>',
      badge: '<module>',
      badgeTone: 'neutral',
      semantic: 'DrissionPage 静态入口（<module>）：代码定义中的静态入口，仅符合条件可能到达',
      cardLine: '仅符合条件可能到达',
      framework: 'DrissionPage',
      roleLabel: '<module>',
      domainLabel: 'module'
    },
    drission_sync_main: {
      typeLabel: 'DrissionPage 脚本 · <main>',
      kicker: 'DrissionPage · <main>（__main__）',
      badge: '<main>',
      badgeTone: 'neutral',
      semantic: 'DrissionPage __main__ 静态入口（<main>）：代码定义中的静态入口，仅符合条件可能到达',
      cardLine: '仅符合条件可能到达',
      framework: 'DrissionPage',
      roleLabel: '<main>',
      domainLabel: '__main__'
    }
  };

  // 仅列出真实公开的 Playwright 方法名；非公开内部 token 不得进入界面。
  const PLAYWRIGHT_PUBLIC_APIS = new Set([
    'page.goto', 'page.title', 'page.text_content', 'page.inner_text', 'page.content',
    'page.locator', 'page.url', 'page.wait_for_load_state', 'page.wait_for_selector',
    'page.wait_for_timeout', 'page.wait_for_url', 'page.wait_for_function', 'page.click',
    'page.dblclick', 'page.fill', 'page.type', 'page.press', 'page.check', 'page.uncheck',
    'page.select_option', 'page.hover', 'page.focus', 'page.get_attribute', 'page.input_value',
    'page.is_visible', 'page.is_enabled', 'page.is_checked', 'page.evaluate',
    'page.evaluate_handle', 'page.add_script_tag', 'page.add_init_script', 'page.reload',
    'page.go_back', 'page.go_forward', 'page.close', 'page.on', 'page.once',
    'page.remove_listener', 'page.query_selector', 'page.query_selector_all', 'page.route',
    'page.unroute', 'page.screenshot', 'page.pdf', 'page.emulate_media',
    'page.set_viewport_size', 'page.get_by_role', 'page.get_by_text', 'page.get_by_label',
    'page.get_by_placeholder',
    'locator.inner_text', 'locator.text_content', 'locator.inner_html',
    'locator.all_inner_texts', 'locator.all_text_contents', 'locator.get_attribute',
    'locator.input_value', 'locator.count', 'locator.is_visible', 'locator.is_enabled',
    'locator.is_checked', 'locator.click', 'locator.dblclick', 'locator.fill',
    'locator.press', 'locator.check', 'locator.uncheck', 'locator.select_option',
    'locator.hover', 'locator.focus', 'locator.wait_for', 'locator.evaluate',
    'locator.evaluate_all', 'locator.locator', 'locator.first', 'locator.last',
    'locator.nth', 'locator.filter', 'locator.all', 'locator.get_by_role',
    'locator.get_by_text', 'locator.get_by_label', 'locator.get_by_placeholder'
  ]);

  // 仅当 provenance 证明为 DrissionPage 规则时，按动作种类展示这些真实公开方法名。
  const DRISSION_PUBLIC_APIS_BY_KIND = {
    browser_navigation: new Set(['ChromiumPage.get', 'ChromiumTab.get']),
    dom_read: new Set([
      'ChromiumPage.title', 'ChromiumTab.title',
      'ChromiumPage.ele.text', 'ChromiumTab.ele.text', 'ChromiumElement.text'
    ]),
    browser_return: new Set(),
    yield_item: new Set()
  };

  const PLAYWRIGHT_LIMIT_CODE = 'pw_limit_actions';
  const PLAYWRIGHT_LIMIT_TEXT = 'Playwright 操作超过本次 256 步上限，本次未展示这部分流程。';
  const PLAYWRIGHT_ASYNC_LIMIT_CODE = 'pw_async_limit_actions';
  const PLAYWRIGHT_ASYNC_LIMIT_TEXT = 'Playwright 同步与异步操作合计超过本次 256 步上限，本次整段省略这部分 Playwright 流程，未加入部分结果。';
  const DRISSION_LIMIT_CODE = 'drission_limit_actions';
  const DRISSION_LIMIT_TEXT = 'DrissionPage 操作超过本次 256 步上限，本次整段省略这部分流程。';
  const STATIC_STATUS_TEXT = '静态分析 · 未运行';

  // 仅为本轮新增的已知边种类提供固定标签；既有 Scrapy 边保持原逻辑。
  const EDGE_KIND_INFO = {
    yield_item: {
      lines: ['产出数据', '不表示已入库/已写磁盘'],
      tone: 'memory',
      tip: '产出数据（不表示已入库/已写磁盘）'
    },
    persistence_write: {
      lines: ['持久化写入', '静态代码意图；未执行'],
      tone: 'memory',
      tip: '代码中的持久化写入（静态代码意图；未执行）'
    },
    source_order: {
      lines: ['源码顺序', '不是运行顺序'],
      tone: 'call',
      tip: '源码顺序（不是运行顺序）'
    },
    browser_navigation: {
      lines: ['页面导航'],
      tone: 'call',
      tip: '页面导航'
    },
    dom_read: {
      lines: ['读取页面数据'],
      tone: 'call',
      tip: '读取页面数据'
    },
    browser_return: {
      lines: ['返回提取结果', '不表示入库'],
      tone: 'call',
      tip: '返回提取结果（不表示入库）'
    }
  };

  const PLAYWRIGHT_ASYNC_EDGE_INFO = {
    browser_navigation: {
      lines: ['异步 · 页面导航'],
      tone: 'call',
      tip: 'Playwright 异步页面导航（await 表示代码等待调用，不表示运行完成）'
    },
    dom_read: {
      lines: ['异步 · 读取页面数据'],
      tone: 'call',
      tip: 'Playwright 异步读取页面数据（await 表示代码等待调用，不表示运行完成）'
    },
    browser_return: {
      lines: ['异步 · 返回提取结果', '不表示入库'],
      tone: 'call',
      tip: 'Playwright 异步返回提取结果（不表示入库）'
    },
    yield_item: {
      lines: ['异步 · 产出数据', '不表示已入库/已写磁盘'],
      tone: 'memory',
      tip: 'Playwright 异步产出数据（不表示已入库/已写磁盘）'
    },
    source_order: {
      lines: ['异步源码顺序', '不是运行顺序'],
      tone: 'call',
      tip: 'Playwright 异步源码顺序（不是运行顺序；不推断 asyncio.gather 或任务的触发顺序）'
    }
  };

  const DRISSION_EDGE_INFO = {
    browser_navigation: {
      lines: ['DrissionPage 页面导航'],
      tone: 'call',
      tip: 'DrissionPage 页面导航（静态动作）'
    },
    dom_read: {
      lines: ['DrissionPage 读取页面数据'],
      tone: 'call',
      tip: 'DrissionPage 读取页面数据（静态动作）'
    },
    browser_return: {
      lines: ['DrissionPage 返回提取结果', '不表示入库'],
      tone: 'call',
      tip: 'DrissionPage 返回提取结果（不表示入库）'
    },
    yield_item: {
      lines: ['DrissionPage 产出数据', '不表示已入库/已写磁盘'],
      tone: 'memory',
      tip: 'DrissionPage 产出数据（不表示已入库/已写磁盘）'
    }
  };

  const KNOWN_EDGE_KINDS = new Set([
    'schedule', 'callback', 'errback', 'call', 'memory_write',
    'yield_item', 'persistence_write', 'source_order',
    'browser_navigation', 'dom_read', 'browser_return'
  ]);

  function isObj(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function own(obj, key) {
    return obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  }

  function str(value, fallback) {
    if (value === null || value === undefined) return fallback === undefined ? '' : fallback;
    return String(value);
  }

  function intOr(value, fallback) {
    return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
  }

  function normPath(value) {
    if (typeof value !== 'string') return null;
    let p = value.trim().replace(/\\/g, '/');
    if (!p) return null;
    while (p.indexOf('./') === 0) p = p.slice(2);
    if (!p || p.charAt(0) === '/' || /^[A-Za-z]:\//.test(p)) return null;
    if (p.split('/').indexOf('..') !== -1) return null;
    return p;
  }

  function sourceLines(text) {
    if (typeof text !== 'string') return [];
    let s = text.replace(/\r\n?/g, '\n');
    if (s === '') return [];
    if (s.charAt(s.length - 1) === '\n') s = s.slice(0, -1);
    return s.split('\n');
  }

  function validateAnchor(anchor, expectedPath, lines) {
    if (!isObj(anchor)) return { ok: false, reason: '缺少锚点' };
    const path = normPath(anchor.path);
    if (!path) return { ok: false, reason: '锚点路径缺失或不是安全相对路径' };
    if (!expectedPath || path !== expectedPath) return { ok: false, reason: '锚点路径与节点路径不一致' };
    if (anchor.columnUnit !== undefined && anchor.columnUnit !== null && anchor.columnUnit !== 'utf16') {
      return { ok: false, reason: '列单位不是 utf16' };
    }
    if (anchor.lineBase !== undefined && anchor.lineBase !== null && Number(anchor.lineBase) !== 1) {
      return { ok: false, reason: '行号基准不是 1' };
    }
    if (anchor.columnBase !== undefined && anchor.columnBase !== null && Number(anchor.columnBase) !== 0) {
      return { ok: false, reason: '列基准不是 0' };
    }
    const sl = Number(anchor.startLine);
    const sc = Number(anchor.startColumn);
    const el = Number(anchor.endLine);
    const ec = Number(anchor.endColumn);
    if (!Number.isInteger(sl) || !Number.isInteger(sc) || !Number.isInteger(el) || !Number.isInteger(ec)) {
      return { ok: false, reason: '锚点行列不是整数' };
    }
    if (sl < 1 || el < sl || sc < 0 || ec < 0) {
      return { ok: false, reason: '锚点行列超出合法范围' };
    }
    if (sl === el && ec < sc) return { ok: false, reason: '同一行的结束列早于起始列' };
    if (lines) {
      if (sl > lines.length || el > lines.length) {
        return { ok: false, reason: '锚点行号超出源码范围' };
      }
      if (sc > lines[sl - 1].length || ec > lines[el - 1].length) {
        return { ok: false, reason: '锚点 UTF-16 列范围超出该行长度' };
      }
    }
    return {
      ok: true,
      path: path,
      startLine: sl,
      startColumn: sc,
      endLine: el,
      endColumn: ec
    };
  }

  function formatSpan(info) {
    if (!info || !info.ok) return 'L?';
    return info.startLine === info.endLine
      ? 'L' + info.startLine
      : 'L' + info.startLine + '–' + info.endLine;
  }

  function formatLineRange(info) {
    if (!info || !info.ok) return '';
    return info.startLine === info.endLine
      ? '第 ' + info.startLine + ' 行'
      : '第 ' + info.startLine + '–' + info.endLine + ' 行';
  }

  function textWidthPx(text, fontSize) {
    let w = 0;
    for (const ch of str(text)) {
      const cp = ch.codePointAt(0);
      const wide = (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x3000 && cp <= 0x303f);
      w += wide ? fontSize : fontSize * 0.57;
    }
    return w;
  }

  function fitChineseTitle(text, maxPx, preferredSize) {
    const s = str(text);
    if (!s) return { text: '', fontSize: preferredSize };
    if (textWidthPx(s, preferredSize) <= maxPx) return { text: s, fontSize: preferredSize };
    let size = preferredSize;
    while (size > 13 && textWidthPx(s, size) > maxPx) size -= 0.5;
    if (textWidthPx(s, size) <= maxPx) return { text: s, fontSize: size };
    return { text: fitText(s, maxPx, size), fontSize: size };
  }

  function fitText(text, maxPx, fontSize) {
    const s = str(text);
    if (!s) return '';
    if (textWidthPx(s, fontSize) <= maxPx) return s;
    let used = 0;
    let out = '';
    const limit = Math.max(0, maxPx - fontSize);
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      const wide = (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x3000 && cp <= 0x303f);
      const w = wide ? fontSize : fontSize * 0.57;
      if (used + w > limit) break;
      out += ch;
      used += w;
    }
    return (out || '') + '…';
  }

  function safeToken(value) {
    return str(value, 'unknown').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
  }

  function semanticNodeMeta(kind) {
    return Object.prototype.hasOwnProperty.call(SEMANTIC_NODE_KINDS, kind)
      ? SEMANTIC_NODE_KINDS[kind]
      : null;
  }

  function edgeKindMeta(kind) {
    return Object.prototype.hasOwnProperty.call(EDGE_KIND_INFO, kind)
      ? EDGE_KIND_INFO[kind]
      : null;
  }

  function ruleOf(raw) {
    return isObj(raw.provenance) ? str(raw.provenance.rule, '') : '';
  }

  function drissionRuleOf(raw) {
    if (!isObj(raw) || !isObj(raw.provenance)) return '';
    if (raw.provenance.source !== 'static-ast') return '';
    const rule = str(raw.provenance.rule, '');
    return DRISSION_RULES.has(rule) ? rule : '';
  }

  function playwrightProvenanceRule(raw) {
    if (!isObj(raw) || !isObj(raw.provenance)) return '';
    if (raw.provenance.source !== PLAYWRIGHT_PROVENANCE_SOURCE) return '';
    return str(raw.provenance.rule, '');
  }

  function playwrightAsyncProvenanceRule(raw) {
    if (!isObj(raw) || !isObj(raw.provenance)) return '';
    if (raw.provenance.source !== PLAYWRIGHT_ASYNC_PROVENANCE_SOURCE) return '';
    return str(raw.provenance.rule, '');
  }

  function playwrightSyncRuleOf(node) {
    if (!node || node.kind !== 'function') return '';
    const rule = playwrightProvenanceRule(node.raw);
    return PLAYWRIGHT_SYNC_FUNCTION_RULES.has(rule) ? rule : '';
  }

  function playwrightAsyncRuleOf(node) {
    if (!node || node.kind !== 'function') return '';
    const rule = playwrightAsyncProvenanceRule(node.raw);
    return PLAYWRIGHT_ASYNC_FUNCTION_RULES.has(rule) ? rule : '';
  }

  function playwrightRuleOf(node) {
    return playwrightSyncRuleOf(node) || playwrightAsyncRuleOf(node);
  }

  function isPlaywrightSyncFunction(node) {
    return playwrightSyncRuleOf(node) !== '';
  }

  function isPlaywrightAsyncFunction(node) {
    return playwrightAsyncRuleOf(node) !== '';
  }

  function isPlaywrightFunction(node) {
    return playwrightRuleOf(node) !== '';
  }

  function playwrightActionRuleOf(node) {
    if (!node || !isObj(node.raw)) return '';
    const allowed = Object.prototype.hasOwnProperty.call(PLAYWRIGHT_ACTION_RULES_BY_KIND, node.kind)
      ? PLAYWRIGHT_ACTION_RULES_BY_KIND[node.kind]
      : null;
    if (!allowed) return '';
    const provenance = node.raw.provenance;
    if (!isObj(provenance)) return '';
    const rule = str(provenance.rule, '');
    if (!allowed.has(rule)) return '';
    const source = str(provenance.source, '');
    if (PLAYWRIGHT_ASYNC_ACTION_RULES.has(rule)) {
      return source === PLAYWRIGHT_ASYNC_PROVENANCE_SOURCE ? rule : '';
    }
    return source === PLAYWRIGHT_PROVENANCE_SOURCE ? rule : '';
  }

  function isPlaywrightAsyncActionNode(node) {
    if (!node || !Object.prototype.hasOwnProperty.call(PLAYWRIGHT_ACTION_RULES_BY_KIND, node.kind)) {
      return false;
    }
    if (node.playwrightAsyncEvidence === true) return true;
    const rule = playwrightActionRuleOf(node);
    return rule !== '' && PLAYWRIGHT_ASYNC_ACTION_RULES.has(rule);
  }

  function playwrightAsyncEdgeRuleOf(raw) {
    const rule = playwrightAsyncProvenanceRule(raw);
    if (PLAYWRIGHT_ASYNC_ACTION_RULES.has(rule) || PLAYWRIGHT_ASYNC_SOURCE_ORDER_RULES.has(rule)) {
      return rule;
    }
    return '';
  }

  function isPlaywrightAsyncEdge(edge) {
    return !!(edge && isObj(edge.raw) && playwrightAsyncEdgeRuleOf(edge.raw) !== '');
  }

  function drissionFunctionRuleOf(node) {
    if (!node || node.kind !== 'function') return '';
    const rule = drissionRuleOf(node.raw);
    return rule === 'drission_sync_function' ? rule : '';
  }

  function isDrissionSyncFunction(node) {
    return drissionFunctionRuleOf(node) !== '';
  }

  function isDrissionFlowNode(node) {
    if (!node || !Object.prototype.hasOwnProperty.call(DRISSION_NODE_KINDS, node.kind)) return false;
    return drissionRuleOf(node.raw) === 'drission_sync_flow';
  }

  function isDrissionFlowEdge(edge) {
    return !!(edge && isObj(edge.raw) && drissionRuleOf(edge.raw) === 'drission_sync_flow');
  }

  function isDrissionOwner(node) {
    if (!node) return false;
    if (node.kind !== 'function' && node.kind !== 'browser_script') return false;
    const rule = drissionRuleOf(node.raw);
    if (node.kind === 'function') return rule === 'drission_sync_function';
    return rule === 'drission_sync_module' || rule === 'drission_sync_main';
  }

  function browserScriptMeta(node) {
    if (!node || node.kind !== 'browser_script') return null;
    const rule = playwrightProvenanceRule(node.raw);
    if (Object.prototype.hasOwnProperty.call(BROWSER_SCRIPT_RULES, rule)) {
      return BROWSER_SCRIPT_RULES[rule];
    }
    const drissionRule = drissionRuleOf(node.raw);
    if (drissionRule && Object.prototype.hasOwnProperty.call(DRISSION_SCRIPT_RULES, drissionRule)) {
      return DRISSION_SCRIPT_RULES[drissionRule];
    }
    return null;
  }

  function drissionActionMeta(node) {
    if (!isDrissionFlowNode(node)) return null;
    return DRISSION_NODE_KINDS[node.kind] || null;
  }

  function semanticMetaFor(node) {
    if (!node) return null;
    const drissionMeta = drissionActionMeta(node);
    if (drissionMeta) return drissionMeta;
    return semanticNodeMeta(node.kind);
  }

  function safeSemanticMeta(node) {
    if (!node) return null;
    const base = semanticMetaFor(node);
    return base || browserScriptMeta(node);
  }

  function isSafeSemanticNode(node) {
    return !!(node && (semanticNodeMeta(node.kind) || node.kind === 'browser_script' ||
      isPlaywrightFunction(node) || isDrissionSyncFunction(node)));
  }

  function edgeKindMetaFor(edge) {
    const base = edgeKindMeta(edge.kind);
    if (!base) return null;
    if (Object.prototype.hasOwnProperty.call(DRISSION_EDGE_INFO, edge.kind) && isDrissionFlowEdge(edge)) {
      return DRISSION_EDGE_INFO[edge.kind];
    }
    if (Object.prototype.hasOwnProperty.call(PLAYWRIGHT_ASYNC_EDGE_INFO, edge.kind) && isPlaywrightAsyncEdge(edge)) {
      return PLAYWRIGHT_ASYNC_EDGE_INFO[edge.kind];
    }
    return base;
  }

  function certaintyText(value) {
    const key = str(value, '');
    if (!key) return '';
    return Object.prototype.hasOwnProperty.call(CERTAINTY_LABELS, key)
      ? CERTAINTY_LABELS[key]
      : key;
  }

  function safeCertaintyText(value) {
    const key = str(value, '');
    return Object.prototype.hasOwnProperty.call(CERTAINTY_LABELS, key)
      ? CERTAINTY_LABELS[key]
      : '';
  }

  // 只接受精确 Playwright provenance 下本地列出的真实公开 API 标识；内部 token 与字面值串不回显。
  function safePlaywrightApiId(node, kind) {
    if (!node || !PLAYWRIGHT_NODE_KINDS.has(kind)) return '';
    const rule = playwrightActionRuleOf(node);
    if (!rule) return '';
    const rawApi = node.raw && node.raw.api;
    if (typeof rawApi !== 'string') return '';
    const candidate = rawApi.trim();
    return PLAYWRIGHT_PUBLIC_APIS.has(candidate) ? candidate : '';
  }

  // DrissionPage 只接受已证明规则且与动作种类匹配的公开方法名；返回/产出不展示 API。
  function safeDrissionApiId(node, kind) {
    if (!isDrissionFlowNode(node)) return '';
    if (!Object.prototype.hasOwnProperty.call(DRISSION_PUBLIC_APIS_BY_KIND, kind)) return '';
    const allowed = DRISSION_PUBLIC_APIS_BY_KIND[kind];
    const rawApi = node.raw && node.raw.api;
    if (typeof rawApi !== 'string') return '';
    const candidate = rawApi.trim();
    return allowed.has(candidate) ? candidate : '';
  }

  function conciseParts(parts) {
    const out = [];
    parts.forEach(function (part) {
      const text = str(part, '').trim();
      if (!text) return;
      if (out.some(function (item) { return item.indexOf(text) !== -1; })) return;
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (text.indexOf(out[i]) !== -1) out.splice(i, 1);
      }
      out.push(text);
    });
    return out;
  }

  function safeEdgeAnchorText(rawAnchor, edge, sourceMap) {
    if (!isObj(rawAnchor)) return '';
    const p = managedPath(rawAnchor.path);
    if (!p) return '';
    const fromPath = edge && edge.from ? managedPath(edge.from.path) : null;
    const toPath = edge && edge.to ? managedPath(edge.to.path) : null;
    const knownSource = sourceMap && typeof sourceMap.has === 'function' && sourceMap.has(p);
    if (p !== fromPath && p !== toPath && !knownSource) return '';
    const line = Number(rawAnchor.startLine);
    if (!Number.isInteger(line) || line < 1) return '';
    return ' · ' + p + ':' + line;
  }

  // 新语义摘要只展示受管的相对文件路径；绝对路径/URL/控制字符一律视为未知。
  function managedPath(value) {
    const p = normPath(value);
    if (!p) return null;
    if (/[<>:"|?*\u0000-\u001f]/.test(p)) return null;
    return p;
  }

  // 新语义类别保持独立；仅在渲染层复用现有轮廓样式类。
  function visualNodeCategory(category) {
    if (category === 'script') return 'function';
    if (category === 'yield' || category === 'persist' || category === 'action') return 'memory';
    return category;
  }

  function categoryOf(kind) {
    if (kind === 'entry') return 'entry';
    if (kind === 'function') return 'function';
    if (kind === 'request') return 'request';
    if (kind === 'memory_write') return 'memory';
    if (kind === 'browser_script') return 'script';
    const semanticMeta = semanticNodeMeta(kind);
    if (semanticMeta) return semanticMeta.category;
    if (kind === 'unknown') return 'unknown';
    return 'other';
  }

  function nodeDimensions(category) {
    if (category === 'request') return { w: 280, h: 112 };
    if (category === 'memory' || category === 'yield' || category === 'persist' ||
      category === 'action' || category === 'script') {
      return { w: 240, h: 92 };
    }
    return { w: 240, h: 88 };
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeButton(className, text, ariaLabel) {
    const b = el('button', className, text);
    b.type = 'button';
    if (ariaLabel) b.setAttribute('aria-label', ariaLabel);
    return b;
  }

  function clearEl(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function setAttrs(node, attrs) {
    Object.keys(attrs).forEach(function (key) {
      const value = attrs[key];
      if (value !== undefined && value !== null) node.setAttribute(key, String(value));
    });
    return node;
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) setAttrs(node, attrs);
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function isEditableElement(target) {
    if (!target || !target.tagName) return false;
    const tag = target.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function pushMapList(map, key, item) {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(item);
  }

  // ---------- ANN1 local read-only annotation rules (no network / no model) ----------
  const ANNOTATION_RULE_VERSION = 'ann1-local-rule-v1';
  const ANNOTATION_SOURCE_LABEL = '本地规则·基于静态关系';
  const ANNOTATION_OVERLAY_SOURCE_LABEL = '已校验标注·基于静态关系';
  const ANNOTATION_AI_SOURCE_LABEL = 'AI 解读 · 基于静态证据（未运行）';
  const ANNOTATION_AI_CHIP_LABEL = 'AI · 未运行';
  const ANNOTATION_UNKNOWN_TITLE = '用途待解读';
  const ANNOTATION_TITLE_MAX_CHARS = 16;
  const ANNOTATION_SUMMARY_MAX_CHARS = 100;
  const ANNOTATION_MAX_ITEMS = 256; // Keep in sync with MAX_CODE_ANNOTATION_TOTAL in CodeTaskFlowProtocol.ts.
  const ANNOTATION_MAX_STEPS = 256;
  const ANNOTATION_MAX_EDGES = 512;
  const ANNOTATION_NODE_KINDS = new Set([
    'entry', 'function', 'request', 'yield_item', 'memory_write', 'persistence_write',
    'browser_navigation', 'dom_read', 'browser_return', 'browser_script'
  ]);
  const ANNOTATION_EDGE_KINDS = new Set([
    'schedule', 'callback', 'errback', 'call', 'yield_item', 'memory_write',
    'persistence_write', 'browser_navigation', 'dom_read', 'browser_return'
  ]);
  const ANNOTATION_STEP_KINDS = new Set([
    'if', 'elif', 'else', 'for', 'while', 'continue', 'break', 'return', 'raise',
    'statement', 'memory_write', 'yield_item', 'persistence_write',
    'browser_navigation', 'dom_read', 'browser_return'
  ]);
  const ANNOTATION_EDGE_ENDPOINTS = {
    schedule: { from: ['entry', 'function'], to: ['request'] },
    callback: { from: ['request'], to: ['entry', 'function'] },
    errback: { from: ['request'], to: ['entry', 'function'] },
    call: { from: ['entry', 'function'], to: ['entry', 'function'] },
    yield_item: { from: ['entry', 'function'], to: ['yield_item'] },
    memory_write: { from: ['entry', 'function'], to: ['memory_write'] },
    persistence_write: { from: ['entry', 'function'], to: ['persistence_write'] },
    browser_navigation: { from: ['entry', 'function'], to: ['browser_navigation'] },
    dom_read: { from: ['entry', 'function'], to: ['dom_read'] },
    browser_return: { from: ['entry', 'function'], to: ['browser_return'] }
  };
  const ANNOTATION_CERTAINTIES = new Set(['definite', 'conditional', 'possible']);
  const ANNOTATION_COLUMN_UNITS = new Set(['utf16', 'unicode', 'utf8']);

  function annotationResult(confidence, titleZh, evidenceSummary, basisCode) {
    return {
      ruleVersion: ANNOTATION_RULE_VERSION,
      annotated: confidence === 'grounded',
      confidence: confidence,
      titleZh: titleZh,
      evidenceSummary: evidenceSummary,
      basisCode: basisCode,
      sourceLabel: ANNOTATION_SOURCE_LABEL
    };
  }

  function annotationUnknown(basisCode) {
    return annotationResult('unknown', ANNOTATION_UNKNOWN_TITLE, '依据：静态证据不足，未作动作判断', basisCode || 'unknown');
  }

  function annotationEvidence(parts) {
    const kept = [];
    parts.forEach(function (part) {
      if (typeof part === 'string' && part) kept.push(part);
    });
    const text = '依据：' + (kept.length ? kept.join(' + ') : '静态证据不足，未作动作判断');
    return Array.from(text).length > ANNOTATION_SUMMARY_MAX_CHARS
      ? text.slice(0, ANNOTATION_SUMMARY_MAX_CHARS)
      : text;
  }

  function annotationSafeVersion(value) {
    if (typeof value !== 'string') return '';
    const v = value.trim();
    if (!v || v.length > 128) return '';
    if (/[\u0000-\u001f\u007f<>"&\\/]/.test(v)) return '';
    return v;
  }

  function annotationSafeId(value) {
    if (typeof value !== 'string') return '';
    if (!value || value.length > 200) return '';
    if (/[\u0000-\u001f\u007f]/.test(value)) return '';
    return value;
  }

  function annotationPathSafe(value) {
    if (typeof value !== 'string') return '';
    const raw = value.trim();
    if (!raw || raw.length > 180) return '';
    if (/[\u0000-\u001f\u007f]/.test(raw)) return '';
    if (raw.charAt(0) === '/' || raw.indexOf('\\') !== -1 || raw.indexOf('://') !== -1) return '';
    if (!/^[A-Za-z0-9._/-]+$/.test(raw)) return '';
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/.test(raw)) return '';
    const parts = raw.split('/');
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part || part === '.' || part === '..') return '';
    }
    return raw;
  }

  function annotationAnchorTuple(anchor) {
    if (!isObj(anchor)) return null;
    const path = annotationPathSafe(anchor.path);
    if (!path) return null;
    const startLine = anchor.startLine;
    const startColumn = anchor.startColumn;
    const endLine = anchor.endLine;
    const endColumn = anchor.endColumn;
    if (!Number.isInteger(startLine) || !Number.isInteger(startColumn) ||
      !Number.isInteger(endLine) || !Number.isInteger(endColumn)) return null;
    if (startLine < 1 || endLine < 1 || startLine > 1000000 || endLine > 1000000) return null;
    if (startColumn < 0 || endColumn < 0 || startColumn > 1000000 || endColumn > 1000000) return null;
    if (endLine < startLine || (endLine === startLine && endColumn < startColumn)) return null;
    if (typeof anchor.columnUnit !== 'string' || !ANNOTATION_COLUMN_UNITS.has(anchor.columnUnit)) return null;
    return {
      path: path,
      startLine: startLine,
      startColumn: startColumn,
      endLine: endLine,
      endColumn: endColumn,
      columnUnit: anchor.columnUnit
    };
  }

  function annotationAnchorEqual(left, right) {
    return !!(left && right &&
      left.path === right.path &&
      left.startLine === right.startLine &&
      left.startColumn === right.startColumn &&
      left.endLine === right.endLine &&
      left.endColumn === right.endColumn &&
      left.columnUnit === right.columnUnit);
  }

  function annotationSafeRuleForNode(node) {
    if (!node || typeof node.kind !== 'string') return '';
    const kind = node.kind;
    const isFunction = kind === 'function';
    const isScript = kind === 'browser_script';
    const isAction = kind === 'browser_navigation' || kind === 'dom_read' || kind === 'browser_return';
    if (!isFunction && !isScript && !isAction) return '';
    const prov = node.provenance;
    if (!isObj(prov)) return '';
    const source = typeof prov.source === 'string' ? prov.source : '';
    const rule = typeof prov.rule === 'string' ? prov.rule : '';
    if (!rule || rule.length > 64 || !/^[a-z0-9_-]+$/.test(rule)) return '';
    if (source !== 'playwright-ir' && source !== 'static-ast') return '';
    if (isFunction) {
      if (rule === 'playwright_async_function') return source === 'static-ast' ? rule : '';
      if (rule === 'playwright_sync_function') return source === 'playwright-ir' ? rule : '';
      if (rule === 'drission_sync_function') return source === 'static-ast' ? rule : '';
      return '';
    }
    if (isScript) {
      if (rule === 'playwright_sync_module' || rule === 'playwright_sync_main') {
        return source === 'playwright-ir' ? rule : '';
      }
      if (rule === 'drission_sync_module' || rule === 'drission_sync_main') {
        return source === 'static-ast' ? rule : '';
      }
      return '';
    }
    if (kind === 'browser_navigation') {
      if (rule === 'playwright-navigation' || rule === 'playwright_sync_flow') {
        return source === 'playwright-ir' ? rule : '';
      }
    } else if (kind === 'dom_read') {
      if (rule === 'playwright-dom-read' || rule === 'playwright_sync_flow') {
        return source === 'playwright-ir' ? rule : '';
      }
    } else if (kind === 'browser_return') {
      if (rule === 'playwright-return' || rule === 'playwright_sync_flow') {
        return source === 'playwright-ir' ? rule : '';
      }
    }
    if (rule === 'playwright_async_flow' || rule === 'drission_sync_flow') {
      return source === 'static-ast' ? rule : '';
    }
    return '';
  }

  function annotationStepKinds(detail) {
    if (!isObj(detail) || !Array.isArray(detail.steps)) return [];
    const steps = detail.steps;
    if (steps.length > ANNOTATION_MAX_STEPS) return [];
    const out = [];
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (!isObj(step)) continue;
      const rawKind = typeof step.kind === 'string' ? step.kind : (typeof step.type === 'string' ? step.type : '');
      if (ANNOTATION_STEP_KINDS.has(rawKind)) out.push(rawKind);
    }
    return out;
  }

  function annotationEdgeValid(edge, version) {
    if (!isObj(edge)) return false;
    const kind = edge.kind;
    if (typeof kind !== 'string' || !ANNOTATION_EDGE_KINDS.has(kind)) return false;
    if (!annotationSafeId(edge.from) || !annotationSafeId(edge.to)) return false;
    if (edge.versionId !== undefined && annotationSafeVersion(edge.versionId) !== version) return false;
    if (!annotationAnchorTuple(edge.anchor)) return false;
    if (edge.binding !== undefined && edge.binding !== 'static') return false;
    if (kind === 'callback' || kind === 'errback') {
      if (edge.binding !== 'static') return false;
      if (edge.certainty !== undefined && !ANNOTATION_CERTAINTIES.has(edge.certainty)) return false;
    } else if (edge.certainty !== undefined && !ANNOTATION_CERTAINTIES.has(edge.certainty)) {
      return false;
    }
    const fromKind = edge.fromKind;
    const toKind = edge.toKind;
    if (fromKind !== undefined && (typeof fromKind !== 'string' || !ANNOTATION_NODE_KINDS.has(fromKind))) return false;
    if (toKind !== undefined && (typeof toKind !== 'string' || !ANNOTATION_NODE_KINDS.has(toKind))) return false;
    if (fromKind !== undefined || toKind !== undefined) {
      const relation = ANNOTATION_EDGE_ENDPOINTS[kind];
      if (!relation) return false;
      if (fromKind !== undefined && relation.from.indexOf(fromKind) === -1) return false;
      if (toKind !== undefined && relation.to.indexOf(toKind) === -1) return false;
    }
    if (edge.fromPath !== undefined || edge.toPath !== undefined) {
      const epPaths = [];
      if (edge.fromPath !== undefined) {
        const fp = annotationPathSafe(edge.fromPath);
        if (!fp) return false;
        epPaths.push(fp);
      }
      if (edge.toPath !== undefined) {
        const tp = annotationPathSafe(edge.toPath);
        if (!tp) return false;
        epPaths.push(tp);
      }
      if (epPaths.indexOf(annotationAnchorTuple(edge.anchor).path) === -1) return false;
    }
    return true;
  }

  function annotationPaginationCandidate(node) {
    if (!isObj(node) || !isObj(node.pagination)) return false;
    const pag = node.pagination;
    if (pag.candidate !== true) return false;
    if (!Array.isArray(pag.basis)) return false;
    if (pag.basis.length < 1 || pag.basis.length > 32) return false;
    for (let i = 0; i < pag.basis.length; i += 1) {
      if (typeof pag.basis[i] !== 'string') return false;
    }
    return true;
  }

  function annotationCallbackBinding(ctx) {
    if (ctx.inErrback > 0 && ctx.inCallback === 0) {
      const parts = [ctx.inErrback + ' 条失败回调入边'];
      if (ctx.outCall > 0) parts.push(ctx.outCall + ' 条普通调用出边');
      return annotationResult('grounded', '处理失败回调', annotationEvidence(parts), 'function-errback');
    }
    if (ctx.inErrback > 0 && ctx.inCallback > 0) {
      return annotationResult('grounded', '处理成功或失败回调',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.inErrback + ' 条失败回调入边']),
        'function-callback-errback');
    }
    if (ctx.inCallback === 0) return null;
    if (ctx.outLoopSchedule > 0) {
      return annotationResult('grounded', '提交分页后续请求',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.outLoopSchedule + ' 条分页候选调度出边']),
        'function-callback-pagination');
    }
    if (ctx.outSchedule > 0) {
      return annotationResult('grounded', '处理响应并提交后续请求',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.outSchedule + ' 条提交调度出边']),
        'function-callback-schedule');
    }
    if (ctx.outPersist > 0) {
      return annotationResult('grounded', '处理响应并持久化（未执行）',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.outPersist + ' 条持久化写入出边（未执行）']),
        'function-callback-persist');
    }
    if (ctx.outYield > 0) {
      return annotationResult('grounded', '处理响应并产出数据',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.outYield + ' 条产出数据出边']),
        'function-callback-yield');
    }
    if (ctx.outMemory > 0) {
      return annotationResult('grounded', '处理响应并写入内存',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.outMemory + ' 条写入内存出边（不入库）']),
        'function-callback-memory');
    }
    if (ctx.outCall > 0) {
      return annotationResult('grounded', '调用辅助函数',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', ctx.outCall + ' 条普通调用出边']),
        'function-callback-call');
    }
    if (ctx.hasReturn) {
      return annotationResult('grounded', '处理响应并返回计算结果',
        annotationEvidence([ctx.inCallback + ' 条成功回调入边', '有效 return 步骤结构']),
        'function-callback-return');
    }
    return annotationUnknown('function-callback-no-effect');
  }

  function localAnnotation(snapshotVersion, node, trustedEdges, detail) {
    try {
      const version = annotationSafeVersion(snapshotVersion);
      if (!version) return annotationUnknown('invalid-version');
      if (!isObj(node)) return annotationUnknown('invalid-node');
      const nodeId = annotationSafeId(node.id);
      const kind = typeof node.kind === 'string' ? node.kind : '';
      if (!ANNOTATION_NODE_KINDS.has(kind)) return annotationUnknown('unsupported-kind');
      if (!nodeId) return annotationUnknown('invalid-node');
      const nodeAnchor = annotationAnchorTuple(node.anchor);
      if (!nodeAnchor) return annotationUnknown('invalid-anchor');
      if (node.versionId !== undefined && annotationSafeVersion(node.versionId) !== version) {
        return annotationUnknown('version-mismatch');
      }
      if (node.snapshotVersion !== undefined && annotationSafeVersion(node.snapshotVersion) !== version) {
        return annotationUnknown('version-mismatch');
      }
      if (node.path !== undefined) {
        const nodePath = annotationPathSafe(node.path);
        if (!nodePath || nodePath !== nodeAnchor.path) return annotationUnknown('anchor-path-mismatch');
      }

      let edgeList = [];
      let detailObj = detail;
      if (Array.isArray(trustedEdges)) {
        edgeList = trustedEdges;
      } else if (isObj(trustedEdges)) {
        if (Array.isArray(trustedEdges.edges)) edgeList = trustedEdges.edges;
        if (detailObj === undefined && trustedEdges.detail !== undefined) detailObj = trustedEdges.detail;
        if (detailObj === undefined && trustedEdges.steps !== undefined) detailObj = trustedEdges;
      }
      if (edgeList.length > ANNOTATION_MAX_EDGES) edgeList = [];

      let inCallback = 0;
      let inErrback = 0;
      let inCall = 0;
      let outSchedule = 0;
      let outLoopSchedule = 0;
      let outYield = 0;
      let outMemory = 0;
      let outPersist = 0;
      let outCall = 0;
      let outNav = 0;
      let outDom = 0;
      let outReturn = 0;
      let outCallback = 0;
      let outErrback = 0;
      const incomingScheduleFrom = [];
      const outgoingCallbackTo = [];
      const inCallbackFrom = [];
      const outScheduleTo = [];
      for (let i = 0; i < edgeList.length; i += 1) {
        const edge = edgeList[i];
        if (!annotationEdgeValid(edge, version)) continue;
        const isOutgoing = edge.from === nodeId;
        const isIncoming = edge.to === nodeId;
        if (!isOutgoing && !isIncoming) continue;
        if (isIncoming) {
          if (edge.kind === 'callback') { inCallback += 1; inCallbackFrom.push(edge.from); }
          else if (edge.kind === 'errback') inErrback += 1;
          else if (edge.kind === 'call') inCall += 1;
          else if (edge.kind === 'schedule') incomingScheduleFrom.push(edge.from);
        }
        if (isOutgoing) {
          if (edge.kind === 'schedule') {
            outSchedule += 1;
            outScheduleTo.push(edge.to);
            if (edge.targetLoopBack === true || edge.targetPaginationCandidate === true ||
              edge.loopBack === true || edge.paginationCandidate === true) {
              outLoopSchedule += 1;
            }
          } else if (edge.kind === 'yield_item') outYield += 1;
          else if (edge.kind === 'memory_write') outMemory += 1;
          else if (edge.kind === 'persistence_write') outPersist += 1;
          else if (edge.kind === 'call') outCall += 1;
          else if (edge.kind === 'browser_navigation') outNav += 1;
          else if (edge.kind === 'dom_read') outDom += 1;
          else if (edge.kind === 'browser_return') outReturn += 1;
          else if (edge.kind === 'callback') { outCallback += 1; outgoingCallbackTo.push(edge.to); }
          else if (edge.kind === 'errback') outErrback += 1;
        }
      }
      if (inCallbackFrom.length && outScheduleTo.length) {
        const loopTargets = new Set();
        outScheduleTo.forEach(function (targetId) {
          if (inCallbackFrom.indexOf(targetId) !== -1) loopTargets.add(targetId);
        });
        if (loopTargets.size > outLoopSchedule) outLoopSchedule = loopTargets.size;
      }

      const stepKinds = annotationStepKinds(detailObj);
      const hasFor = stepKinds.indexOf('for') !== -1;
      const hasWhile = stepKinds.indexOf('while') !== -1;
      const hasIf = stepKinds.indexOf('if') !== -1 || stepKinds.indexOf('elif') !== -1 || stepKinds.indexOf('else') !== -1;
      const hasReturn = stepKinds.indexOf('return') !== -1;
      const hasContinue = stepKinds.indexOf('continue') !== -1;

      const callbackCtx = {
        inCallback: inCallback, inErrback: inErrback, outLoopSchedule: outLoopSchedule,
        outSchedule: outSchedule, outYield: outYield, outMemory: outMemory,
        outPersist: outPersist, outCall: outCall, hasReturn: hasReturn
      };
      if (kind === 'entry') {
        const entryCallback = annotationCallbackBinding(callbackCtx);
        if (entryCallback) return entryCallback;
        if (outSchedule > 0) {
          if (hasFor) {
            return annotationResult('grounded', '遍历入口并提交请求',
              annotationEvidence([outSchedule + ' 条提交调度出边', '有效 for 步骤结构']),
              'entry-schedule-for');
          }
          return annotationResult('grounded', '入口提交请求',
            annotationEvidence([outSchedule + ' 条提交调度出边']),
            'entry-schedule');
        }
        const actionTotal = outNav + outDom + outReturn;
        if (actionTotal > 0) {
          const title = outNav > 0 && outDom > 0 && outReturn > 0
            ? '导航读取并返回结果'
            : (outNav > 0 && outDom > 0 ? '导航并读取页面数据'
              : (outNav > 0 && outReturn > 0 ? '导航并返回结果'
                : (outDom > 0 && outReturn > 0 ? '读取并返回结果'
                  : (outNav > 0 ? '执行页面导航' : (outDom > 0 ? '读取页面数据' : '返回提取结果')))));
          return annotationResult('grounded', title,
            annotationEvidence([actionTotal + ' 条浏览器动作归属边']),
            'entry-browser-actions');
        }
        return annotationResult('grounded', '启动入口流程',
          annotationEvidence(['入口节点，未发现提交调度出边']),
          'entry-default');
      }

      if (kind === 'function') {
        const rule = annotationSafeRuleForNode(node);
        const isAsyncFn = rule === 'playwright_async_function';
        const isBrowserFn = rule === 'playwright_sync_function' || rule === 'playwright_async_function' ||
          rule === 'drission_sync_function';
        const functionCallback = annotationCallbackBinding(callbackCtx);
        if (functionCallback) return functionCallback;
        const actionTotal = outNav + outDom + outReturn;
        if (actionTotal > 0 || isBrowserFn) {
          let title = '';
          if (actionTotal === 0) {
            title = isAsyncFn ? '异步浏览器流程' : '浏览器流程函数';
          } else if (outNav > 0 && outDom > 0 && outReturn > 0) {
            title = isAsyncFn ? '异步导航读取并返回' : '导航读取并返回结果';
          } else if (outNav > 0 && outDom > 0) {
            title = isAsyncFn ? '异步导航并读取页面' : '导航并读取页面数据';
          } else if (outNav > 0 && outReturn > 0) {
            title = isAsyncFn ? '异步导航并返回结果' : '导航并返回结果';
          } else if (outDom > 0 && outReturn > 0) {
            title = isAsyncFn ? '异步读取并返回结果' : '读取并返回结果';
          } else if (outNav > 0) {
            title = isAsyncFn ? '异步页面导航' : '执行页面导航';
          } else if (outDom > 0) {
            title = isAsyncFn ? '异步读取页面数据' : '读取页面数据';
          } else {
            title = isAsyncFn ? '异步返回提取结果' : '返回提取结果';
          }
          const evidenceParts = [];
          if (actionTotal > 0) evidenceParts.push(actionTotal + ' 条浏览器动作归属边');
          if (isBrowserFn && rule) evidenceParts.push(isAsyncFn ? '异步函数规则' : '浏览器函数规则');
          if (rule === 'drission_sync_function') evidenceParts.push('DrissionPage 函数规则');
          if (!evidenceParts.length) evidenceParts.push('有效锚点');
          return annotationResult('grounded', title, annotationEvidence(evidenceParts), 'function-browser');
        }
        if (outPersist > 0) {
          return annotationResult('grounded', '代码中的持久化写入（未执行）',
            annotationEvidence([outPersist + ' 条持久化写入出边（静态代码意图，未执行）']),
            'function-persist');
        }
        if (outMemory > 0) {
          return annotationResult('grounded', '写入内存（非入库）',
            annotationEvidence([outMemory + ' 条写入内存出边（不入库）']),
            'function-memory');
        }
        if (outYield > 0) {
          return annotationResult('grounded', '产出数据（未入库）',
            annotationEvidence([outYield + ' 条产出数据出边']),
            'function-yield');
        }
        if (outSchedule > 0) {
          const title = outLoopSchedule > 0 ? '提交分页后续请求' : '提交后续请求';
          return annotationResult('grounded', title,
            annotationEvidence([outSchedule + ' 条提交调度出边']),
            outLoopSchedule > 0 ? 'function-pagination-schedule' : 'function-schedule');
        }
        if (outCall > 0) {
          return annotationResult('grounded', '调用辅助函数',
            annotationEvidence([outCall + ' 条普通调用出边']),
            'function-call');
        }
        const structureKinds = [];
        ['for', 'while', 'if', 'elif', 'else', 'continue', 'break', 'return', 'raise'].forEach(function (token) {
          if (stepKinds.indexOf(token) !== -1) structureKinds.push(token);
        });
        const hasLoop = hasFor || hasWhile;
        if (hasLoop || hasIf || hasReturn) {
          let title = '';
          if (hasLoop && hasIf) title = hasContinue ? '循环中按条件跳过' : '按条件重复处理步骤';
          else if (hasLoop) title = '重复执行循环步骤';
          else if (hasIf && hasReturn) title = '按条件分支并返回结果';
          else if (hasIf) title = '按条件执行分支步骤';
          else if (hasReturn) title = '返回计算结果';
          if (!title) title = '返回计算结果';
          return annotationResult('grounded', title,
            annotationEvidence(['有效步骤结构：' + structureKinds.join('/')]),
            'function-structure');
        }
        if (inCall > 0) {
          return annotationResult('grounded', '被调用的辅助函数',
            annotationEvidence([inCall + ' 条普通调用入边']),
            'function-called-helper');
        }
        return annotationUnknown('function-no-evidence');
      }

      if (kind === 'request') {
        let loopBack = node.loopBack === true;
        if (!loopBack && incomingScheduleFrom.length && outgoingCallbackTo.length) {
          loopBack = incomingScheduleFrom.some(function (fromId) {
            return outgoingCallbackTo.indexOf(fromId) !== -1;
          });
        }
        const paginationCandidate = annotationPaginationCandidate(node);
        if (loopBack && paginationCandidate) {
          return annotationResult('grounded', '分页候选回环请求',
            annotationEvidence(['loopBack 标记', '分页候选标记（仅候选，不表示运行成功）']),
            'request-loopback-pagination');
        }
        if (loopBack) {
          return annotationResult('grounded', '回到当前回调的请求',
            annotationEvidence(['loopBack 标记（仅静态回环候选）']),
            'request-loopback');
        }
        if (paginationCandidate) {
          return annotationResult('grounded', '分页候选后续请求',
            annotationEvidence(['分页候选标记（仅候选，不表示运行成功）']),
            'request-pagination');
        }
        if (outCallback === 0 && outErrback === 0) {
          return annotationResult('grounded', '回调未绑定请求',
            annotationEvidence(['未发现受信任的回调绑定边']),
            'request-unbound');
        }
        return annotationResult('grounded', '向调度器提交请求',
          annotationEvidence(['请求节点 + 受信任回调绑定', '提交调度不等于回调立即执行']),
          'request-scheduled');
      }

      if (kind === 'yield_item') {
        return annotationResult('grounded', '产出数据（未入库）',
          annotationEvidence(['yield_item 节点（不表示已入库/已写磁盘）']),
          'yield-node');
      }
      if (kind === 'memory_write') {
        return annotationResult('grounded', '写入内存（非入库）',
          annotationEvidence(['memory_write 节点（仅内存容器修改，不声称入库）']),
          'memory-node');
      }
      if (kind === 'persistence_write') {
        return annotationResult('grounded', '代码中的持久化写入（未执行）',
          annotationEvidence(['persistence_write 节点（静态代码意图，未执行）']),
          'persistence-node');
      }
      if (kind === 'browser_navigation' || kind === 'dom_read' || kind === 'browser_return') {
        const rule = annotationSafeRuleForNode(node);
        const isAsyncAction = rule === 'playwright_async_flow';
        const isDrissionAction = rule === 'drission_sync_flow';
        let title = '';
        if (kind === 'browser_navigation') title = isAsyncAction ? '异步页面导航' : '执行页面导航';
        else if (kind === 'dom_read') title = isAsyncAction ? '异步读取页面数据' : '读取页面数据';
        else title = isAsyncAction ? '异步返回提取结果' : '返回提取结果';
        const parts = [kind + ' 动作节点'];
        if (isAsyncAction) parts.push('异步动作规则');
        else if (isDrissionAction) parts.push('DrissionPage 动作规则');
        else parts.push('有效锚点');
        return annotationResult('grounded', title, annotationEvidence(parts), 'action-node');
      }
      if (kind === 'browser_script') {
        const rule = annotationSafeRuleForNode(node);
        if (rule === 'playwright_sync_module') {
          return annotationResult('grounded', '模块脚本入口',
            annotationEvidence(['browser_script 节点 + 模块脚本规则']),
            'script-module');
        }
        if (rule === 'playwright_sync_main') {
          return annotationResult('grounded', '直接启动脚本',
            annotationEvidence(['browser_script 节点 + 直接启动规则']),
            'script-main');
        }
        if (rule === 'drission_sync_module') {
          return annotationResult('grounded', 'DrissionPage脚本入口',
            annotationEvidence(['browser_script 节点 + DrissionPage 模块规则']),
            'drission-script-module');
        }
        if (rule === 'drission_sync_main') {
          return annotationResult('grounded', 'DrissionPage启动入口',
            annotationEvidence(['browser_script 节点 + DrissionPage 启动规则']),
            'drission-script-main');
        }
        return annotationUnknown('script-unknown');
      }
      return annotationUnknown('unsupported-kind');
    } catch (error) {
      return annotationUnknown('invalid-input');
    }
  }

  // Mount-only incident index over the complete trusted-edge descriptor list.
  // Returns a selector or null; null means callers must fall back to the original full list.
  function buildAnnotationEdgeIndex(edgeList, version) {
    if (!Array.isArray(edgeList) || edgeList.length > ANNOTATION_MAX_EDGES) return null;
    const positionsById = new Map();
    try {
      for (let i = 0; i < edgeList.length; i += 1) {
        const edge = edgeList[i];
        if (!isObj(edge) || Object.getPrototypeOf(edge) !== Object.prototype ||
          typeof edge.from !== 'string' || typeof edge.to !== 'string') {
          return null;
        }
        // Audit the bounded list once for validator exceptions; boolean outcomes are
        // ignored here so localAnnotation still validates every selected descriptor.
        annotationEdgeValid(edge, version);
        let positions = positionsById.get(edge.from);
        if (!positions) {
          positions = [];
          positionsById.set(edge.from, positions);
        }
        positions.push(i);
        if (edge.to !== edge.from) {
          let toPositions = positionsById.get(edge.to);
          if (!toPositions) {
            toPositions = [];
            positionsById.set(edge.to, toPositions);
          }
          toPositions.push(i);
        }
      }
    } catch (error) {
      return null;
    }
    return function selectIncidentEdges(nodeId) {
      const positions = typeof nodeId === 'string' && nodeId ? positionsById.get(nodeId) : undefined;
      if (!positions) return [];
      const incident = new Array(positions.length);
      for (let k = 0; k < positions.length; k += 1) incident[k] = edgeList[positions[k]];
      return incident;
    };
  }

  function annotationSafeVisibleText(value, maxChars) {
    if (typeof value !== 'string') return '';
    const text = value.trim();
    if (!text || Array.from(text).length > maxChars) return '';
    if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return '';
    if (/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/.test(text)) return '';
    if (/[\u2028\u2029\u{fe00}-\u{fe0f}\u{e0000}-\u{e007f}]/u.test(text)) return '';
    if (/[<>]/.test(text)) return '';
    if (/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.test(text)) return '';
    if (/https?:\/\/|www\.|:\/\/|javascript:|data:|file:|ftp:\/\//i.test(text)) return '';
    if (/[\/\\]/.test(text)) return '';
    if (/\.\./.test(text)) return '';
    if (/(?:^|[^a-z0-9])(?:[a-z0-9_-]+\.)+(?:py|rs|js|mjs|ts|tsx|json|txt|md|html|exe|dll|sqlite|db|log|env|yml|yaml|toml)\b/i.test(text)) return '';
    if (/\b[a-z0-9-]+\.(?:com|cn|net|org|io|dev|app)\b/i.test(text)) return '';
    if (/[{}[\]`]/.test(text)) return '';
    return text;
  }

  function validateAnnotationsSidecar(sidecar, managedVersion, graphNodes) {
    const failed = function (message) {
      return { ok: false, errors: [message], annotations: Object.create(null) };
    };
    try {
      if (graphNodes === undefined && isObj(managedVersion)) {
        const snapshotArg = managedVersion;
        graphNodes = isObj(snapshotArg.graph) && Array.isArray(snapshotArg.graph.nodes)
          ? snapshotArg.graph.nodes
          : (Array.isArray(snapshotArg.nodes) ? snapshotArg.nodes : undefined);
        managedVersion = snapshotArg.versionId;
      }
      if (isObj(graphNodes) && Array.isArray(graphNodes.nodes)) graphNodes = graphNodes.nodes;
      if (isObj(graphNodes) && isObj(graphNodes.graph) && Array.isArray(graphNodes.graph.nodes)) graphNodes = graphNodes.graph.nodes;
      if (!isObj(sidecar)) return failed('sidecar 必须为普通对象');
      const topKeys = Object.keys(sidecar);
      for (let i = 0; i < topKeys.length; i += 1) {
        if (topKeys[i] !== 'schemaVersion' && topKeys[i] !== 'versionId' && topKeys[i] !== 'items') {
          return failed('sidecar 含未允许字段');
        }
      }
      if (sidecar.schemaVersion !== 1) return failed('schemaVersion 必须为 1');
      const version = annotationSafeVersion(sidecar.versionId);
      const expected = annotationSafeVersion(managedVersion);
      if (!version || !expected || version !== expected) return failed('sidecar 版本与已受管版本不一致');
      if (!Array.isArray(sidecar.items) || sidecar.items.length > ANNOTATION_MAX_ITEMS) {
        return failed('items 无效或超过上限');
      }
      if (!Array.isArray(graphNodes)) return failed('缺少图谱节点列表');
      const graphMap = new Map();
      const duplicateGraphIds = new Set();
      for (let i = 0; i < graphNodes.length; i += 1) {
        const raw = graphNodes[i];
        if (!isObj(raw)) continue;
        const id = annotationSafeId(raw.id);
        if (!id) continue;
        if (graphMap.has(id)) {
          duplicateGraphIds.add(id);
          continue;
        }
        graphMap.set(id, annotationAnchorTuple(raw.anchor));
      }
      if (graphMap.size > 4096) return failed('图谱节点数量超过上限');
      const annotations = Object.create(null);
      const seenIds = new Set();
      for (let i = 0; i < sidecar.items.length; i += 1) {
        const item = sidecar.items[i];
        if (!isObj(item)) return failed('item 必须为普通对象');
        const itemKeys = Object.keys(item);
        const allowedKeys = ['nodeId', 'anchor', 'titleZh', 'evidenceSummary', 'confidence'];
        if (itemKeys.length !== allowedKeys.length) return failed('item 字段数量不符');
        for (let k = 0; k < itemKeys.length; k += 1) {
          if (allowedKeys.indexOf(itemKeys[k]) === -1) return failed('item 含未允许字段');
        }
        const nodeId = annotationSafeId(item.nodeId);
        if (!nodeId || !graphMap.has(nodeId) || duplicateGraphIds.has(nodeId)) {
          return failed('nodeId 不在图谱中或不唯一');
        }
        if (seenIds.has(nodeId)) return failed('sidecar 含重复 nodeId');
        seenIds.add(nodeId);
        const graphAnchor = graphMap.get(nodeId);
        if (!graphAnchor) return failed('图谱节点锚点无效');
        if (!isObj(item.anchor)) return failed('anchor 必须为普通对象');
        const anchorKeys = Object.keys(item.anchor);
        const requiredAnchorKeys = ['path', 'startLine', 'startColumn', 'endLine', 'endColumn', 'columnUnit'];
        if (anchorKeys.length !== requiredAnchorKeys.length) return failed('anchor 字段数量不符');
        for (let k = 0; k < anchorKeys.length; k += 1) {
          if (requiredAnchorKeys.indexOf(anchorKeys[k]) === -1) return failed('anchor 含未允许字段');
        }
        const anchor = annotationAnchorTuple(item.anchor);
        if (!anchor || !annotationAnchorEqual(anchor, graphAnchor)) return failed('anchor 与图谱节点锚点不精确一致');
        const titleZh = annotationSafeVisibleText(item.titleZh, ANNOTATION_TITLE_MAX_CHARS);
        if (!titleZh) return failed('titleZh 为空、超长或含不允许内容');
        const evidenceSummary = annotationSafeVisibleText(item.evidenceSummary, ANNOTATION_SUMMARY_MAX_CHARS);
        if (!evidenceSummary) return failed('evidenceSummary 为空、超长或含不允许内容');
        if (item.confidence !== 'grounded' && item.confidence !== 'unknown') {
          return failed('confidence 必须为 grounded 或 unknown');
        }
        if (item.confidence === 'grounded') {
          annotations[nodeId] = {
            titleZh: titleZh,
            evidenceSummary: evidenceSummary,
            confidence: 'grounded'
          };
        }
      }
      return { ok: true, errors: [], annotations: annotations };
    } catch (error) {
      return failed('sidecar 校验异常，已按失败处理');
    }
  }

  function mount(host, snapshot) {
    if (!host || typeof host.appendChild !== 'function') {
      function destroy() {}
      destroy.applyAnnotations = function () { return false; };
      return destroy;
    }

    const instanceId = 'os-cc-i' + (++instanceSeq);
    const root = el('div', 'os-cc');
    root.setAttribute('tabindex', '-1');
    const mountOptions = arguments.length > 2 && isObj(arguments[2]) ? arguments[2] : null;

    const snap = isObj(snapshot) ? snapshot : {};
    const graph = isObj(snap.graph) ? snap.graph : {};
    const detailsMap = isObj(snap.details) ? snap.details : {};
    const rawSources = isObj(snap.sources) ? snap.sources : {};
    const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const rawEdges = Array.isArray(graph.edges) ? graph.edges : [];

    const projectTitle = str(own(snap, 'title') || own(graph, 'title'), '未命名项目');
    const hasSnapVersion = snap.versionId !== undefined && snap.versionId !== null && String(snap.versionId) !== '';
    const hasGraphVersion = graph.versionId !== undefined && graph.versionId !== null && String(graph.versionId) !== '';
    const snapVersion = hasSnapVersion ? String(snap.versionId) : '';
    const graphVersion = hasGraphVersion ? String(graph.versionId) : '';
    const versionMismatch = !!(hasSnapVersion && hasGraphVersion && snapVersion !== graphVersion);
    const versionLabel = snapVersion || graphVersion || '未标注';
    const graphDiagnostics = Array.isArray(graph.diagnostics) ? graph.diagnostics : [];
    const hasLimitDiagnostic = function (code) {
      return graphDiagnostics.some(function (item) {
        return isObj(item) && (own(item, 'code') === code || own(item, 'kind') === code);
      });
    };
    const hasPlaywrightLimit = hasLimitDiagnostic(PLAYWRIGHT_LIMIT_CODE);
    const hasPlaywrightAsyncLimit = hasLimitDiagnostic(PLAYWRIGHT_ASYNC_LIMIT_CODE);
    const hasDrissionLimit = hasLimitDiagnostic(DRISSION_LIMIT_CODE);

    const sourceMap = new Map();
    Object.keys(rawSources).forEach(function (rawKey) {
      const p = normPath(rawKey);
      const value = own(rawSources, rawKey);
      if (p && typeof value === 'string' && !sourceMap.has(p)) sourceMap.set(p, value);
    });
    const linesCache = new Map();
    function getLines(path) {
      if (!path || !sourceMap.has(path)) return null;
      if (!linesCache.has(path)) linesCache.set(path, sourceLines(sourceMap.get(path)));
      return linesCache.get(path);
    }

    const invalidRawNodeCount = rawNodes.filter(function (item) { return !isObj(item); }).length;
    const invalidRawEdgeCount = rawEdges.filter(function (item) { return !isObj(item); }).length;

    const nodes = [];
    rawNodes.forEach(function (raw, idx) {
      if (!isObj(raw)) return;
      const key = 'n' + idx;
      const id = raw.id !== undefined && raw.id !== null && String(raw.id) !== '' ? String(raw.id) : 'node-' + (idx + 1);
      const kind = str(raw.kind, 'unknown');
      const category = categoryOf(kind);
      const rawPath = raw.path !== undefined && raw.path !== null
        ? raw.path
        : (isObj(raw.anchor) ? raw.anchor.path : '');
      const expectedPath = normPath(rawPath) || '';
      const lines = expectedPath ? getLines(expectedPath) : null;
      const anchorInfo = validateAnchor(raw.anchor, expectedPath, lines);
      nodes.push({
        key: key,
        idx: idx,
        raw: raw,
        id: id,
        kind: kind,
        category: category,
        path: expectedPath,
        anchorInfo: anchorInfo,
        cyId: key,
        incoming: [],
        outgoing: [],
        box: null
      });
    });

    const byKey = new Map();
    const byOrigId = new Map();
    nodes.forEach(function (node) {
      byKey.set(node.key, node);
      if (!byOrigId.has(node.id)) byOrigId.set(node.id, node);
    });

    const edges = [];
    const skippedEdges = [];
    rawEdges.forEach(function (raw, idx) {
      if (!isObj(raw)) return;
      const key = 'e' + idx;
      const id = raw.id !== undefined && raw.id !== null ? String(raw.id) : key;
      const kind = str(raw.kind, 'unknown');
      const fromId = raw.from !== undefined && raw.from !== null ? String(raw.from) : '';
      const toId = raw.to !== undefined && raw.to !== null ? String(raw.to) : '';
      const from = byOrigId.get(fromId);
      const to = byOrigId.get(toId);
      if (!from || !to) {
        skippedEdges.push({ key: key, raw: raw, id: id, kind: kind, fromId: fromId, toId: toId });
        return;
      }
      const edge = {
        key: key,
        idx: idx,
        raw: raw,
        id: id,
        kind: kind,
        from: from,
        to: to
      };
      edges.push(edge);
      from.outgoing.push(edge);
      to.incoming.push(edge);
    });

    // ANN1: mount-scoped pure-rule memo; no cross-mount / cross-version reuse, no persistence.
    const annotationSnapshotVersion = annotationSafeVersion(snapVersion);
    const annotationGraphVersion = annotationSafeVersion(graphVersion);
    const annotationsEnabled = !versionMismatch &&
      !!annotationSnapshotVersion && !!annotationGraphVersion &&
      annotationSnapshotVersion === annotationGraphVersion;
    const annotationMemo = new Map();
    const annotationTrustedEdges = [];
    if (annotationsEnabled) {
      edges.forEach(function (edge) {
        const raw = edge.raw;
        const rawAnchor = isObj(raw.anchor) ? raw.anchor : null;
        const anchorCopy = rawAnchor ? {
          path: rawAnchor.path,
          startLine: rawAnchor.startLine,
          startColumn: rawAnchor.startColumn,
          endLine: rawAnchor.endLine,
          endColumn: rawAnchor.endColumn,
          columnUnit: rawAnchor.columnUnit
        } : null;
        const fromAnchor = isObj(edge.from.raw.anchor) ? annotationAnchorTuple(edge.from.raw.anchor) : null;
        const toAnchor = isObj(edge.to.raw.anchor) ? annotationAnchorTuple(edge.to.raw.anchor) : null;
        const desc = {
          kind: edge.kind,
          from: edge.from.id,
          to: edge.to.id,
          fromKind: edge.from.kind,
          toKind: edge.to.kind,
          anchor: anchorCopy
        };
        if (typeof raw.binding === 'string') desc.binding = raw.binding;
        if (typeof raw.certainty === 'string') desc.certainty = raw.certainty;
        if (fromAnchor) desc.fromPath = fromAnchor.path;
        if (toAnchor) desc.toPath = toAnchor.path;
        if (edge.kind === 'schedule' && edge.to.kind === 'request') {
          const reqRaw = edge.to.raw;
          let reqInfo = null;
          try { reqInfo = getRequestInfo(edge.to); } catch (ignoreReq) { reqInfo = null; }
          desc.targetLoopBack = reqInfo ? reqInfo.loopBack === true : reqRaw.loopBack === true;
          desc.targetPaginationCandidate = annotationPaginationCandidate(reqRaw) &&
            (!reqInfo || reqInfo.paginationCandidate !== false);
        }
        annotationTrustedEdges.push(desc);
      });
    }
    const annotationEdgeIndex = buildAnnotationEdgeIndex(annotationTrustedEdges, annotationSnapshotVersion);
    let annotationOverlay = null;
    let annotationOverlayIsAi = false;
    if (annotationsEnabled && mountOptions &&
      Object.prototype.hasOwnProperty.call(mountOptions, 'annotationsSidecar')) {
      const validatedSidecar = validateAnnotationsSidecar(
        mountOptions.annotationsSidecar, annotationSnapshotVersion, rawNodes);
      if (validatedSidecar.ok) {
        annotationOverlay = validatedSidecar.annotations;
        annotationOverlayIsAi = mountOptions.annotationsSource === 'ai';
      }
    }
    function annotationFor(node) {
      if (!annotationsEnabled || !node || !isObj(node.raw)) return null;
      try {
        const anchorTuple = annotationAnchorTuple(node.raw.anchor);
        const anchorKey = anchorTuple
          ? [anchorTuple.path, anchorTuple.startLine, anchorTuple.startColumn,
            anchorTuple.endLine, anchorTuple.endColumn, anchorTuple.columnUnit].join(',')
          : 'invalid';
        const memoKey = [annotationSnapshotVersion, annotationGraphVersion, node.id, anchorKey, ANNOTATION_RULE_VERSION].join('|');
        if (annotationMemo.has(memoKey)) return annotationMemo.get(memoKey);
        const detail = Object.prototype.hasOwnProperty.call(detailsMap, node.id) ? detailsMap[node.id] : null;
        const annotationEdges = annotationEdgeIndex
          ? annotationEdgeIndex(annotationSafeId(node.raw.id))
          : annotationTrustedEdges;
        let result = localAnnotation(annotationSnapshotVersion, node.raw, annotationEdges, detail);
        if (annotationOverlay && anchorTuple &&
          Object.prototype.hasOwnProperty.call(annotationOverlay, node.id)) {
          const overlay = annotationOverlay[node.id];
          const overlaySummary = overlay.evidenceSummary.indexOf('依据：') === 0
            ? overlay.evidenceSummary
            : '依据：' + overlay.evidenceSummary;
          result = {
            ruleVersion: result.ruleVersion,
            annotated: true,
            confidence: 'grounded',
            titleZh: overlay.titleZh,
            evidenceSummary: overlaySummary,
            basisCode: annotationOverlayIsAi ? 'ai-overlay' : 'verified-overlay',
            sourceLabel: annotationOverlayIsAi ? ANNOTATION_AI_SOURCE_LABEL : ANNOTATION_OVERLAY_SOURCE_LABEL,
            origin: annotationOverlayIsAi ? 'ai' : 'overlay'
          };
        }
        annotationMemo.set(memoKey, result);
        return result;
      } catch (error) {
        return annotationUnknown('invalid-input');
      }
    }

    // 动作节点的异步归属只来自精确 Playwright 异步 provenance 或异步动作边；不按函数名/标题猜测。
    nodes.forEach(function (node) {
      if (isPlaywrightAsyncActionNode(node)) node.playwrightAsyncEvidence = true;
    });
    edges.forEach(function (edge) {
      if (!Object.prototype.hasOwnProperty.call(PLAYWRIGHT_ACTION_RULES_BY_KIND, edge.to.kind)) return;
      if (edge.kind !== edge.to.kind) return;
      if (!Object.prototype.hasOwnProperty.call(PLAYWRIGHT_ACTION_RULES_BY_KIND, edge.kind)) return;
      if (playwrightAsyncEdgeRuleOf(edge.raw) !== 'playwright_async_flow') return;
      if (!playwrightActionRuleOf(edge.to)) return;
      edge.to.playwrightAsyncEvidence = true;
    });

    let cy = null;
    if (typeof window.cytoscape === 'function') {
      try {
        const cyElements = [];
        nodes.forEach(function (node) {
          cyElements.push({
            group: 'nodes',
            data: { id: node.cyId, sourceId: node.id, kind: node.kind }
          });
        });
        edges.forEach(function (edge) {
          cyElements.push({
            group: 'edges',
            data: {
              id: edge.key,
              source: edge.from.cyId,
              target: edge.to.cyId,
              kind: edge.kind
            }
          });
        });
        const options = {
          headless: true,
          styleEnabled: false,
          elements: cyElements,
          layout: { name: 'preset' }
        };
        cy = window.cytoscape(options);
      } catch (error) {
        if (cy && typeof cy.destroy === 'function') {
          try { cy.destroy(); } catch (ignore) { /* noop */ }
        }
        cy = null;
      }
    }

    function cyNeighborhoodKeys(node) {
      if (cy) {
        const col = cy.getElementById(node.cyId);
        if (col && col.length) {
          const closed = col.closedNeighborhood().nodes();
          if (closed && typeof closed.toArray === 'function') {
            return closed.toArray().map(function (item) { return item.id(); });
          }
          if (typeof closed.map === 'function') return closed.map(function (item) { return item.id(); });
        }
      }
      const keys = [node.key];
      node.incoming.forEach(function (edge) { if (keys.indexOf(edge.from.key) === -1) keys.push(edge.from.key); });
      node.outgoing.forEach(function (edge) { if (keys.indexOf(edge.to.key) === -1) keys.push(edge.to.key); });
      return keys;
    }

    function cyNeighborCount(node) {
      if (cy) {
        const col = cy.getElementById(node.cyId);
        if (col && col.length) {
          return col.neighborhood().nodes().length;
        }
      }
      const set = new Set();
      node.incoming.forEach(function (edge) { set.add(edge.from.key); });
      node.outgoing.forEach(function (edge) { set.add(edge.to.key); });
      set.delete(node.key);
      return set.size;
    }

    function targetNodeForRequest(node) {
      for (let i = 0; i < node.outgoing.length; i += 1) {
        const edge = node.outgoing[i];
        if (edge.kind !== 'callback') continue;
        if (edge.to.kind === 'unknown') continue;
        if (str(edge.raw.binding, 'static') === 'unbound') continue;
        if (edge.raw.certainty === 'unknown') continue;
        return edge.to;
      }
      return null;
    }

    function hasBoundCallbackIncoming(node) {
      return node.incoming.some(function (edge) {
        return edge.kind === 'callback' &&
          edge.to.kind !== 'unknown' &&
          str(edge.raw.binding, 'static') !== 'unbound' &&
          edge.raw.certainty !== 'unknown';
      });
    }

    function getRequestInfo(node) {
      if (node.reqInfo) return node.reqInfo;
      const raw = node.raw;
      const callback = isObj(raw.callback) ? raw.callback : {};
      const errback = isObj(raw.errback) ? raw.errback : null;
      const scheduleEdge = node.incoming.find(function (edge) { return edge.kind === 'schedule'; }) || null;
      const callbackEdges = node.outgoing.filter(function (edge) { return edge.kind === 'callback'; });
      const callbackEdge = callbackEdges.find(function (edge) {
        return edge.to.kind !== 'unknown' &&
          str(edge.raw.binding, 'static') !== 'unbound' &&
          edge.raw.certainty !== 'unknown';
      }) || callbackEdges.find(function (edge) { return edge.to.kind !== 'unknown'; }) || callbackEdges[0] || null;
      const binding = str(callback.binding, callbackEdge ? str(callbackEdge.raw.binding, '') : '');
      let targetNode = null;
      if (binding !== 'unbound') {
        targetNode = targetNodeForRequest(node);
        if (!targetNode && callback.target !== undefined && callback.target !== null) {
          const candidate = byOrigId.get(String(callback.target));
          if (candidate && candidate.kind !== 'unknown') targetNode = candidate;
        }
      }
      let errbackNode = null;
      if (errback && errback.target !== undefined && errback.target !== null) {
        const candidate = byOrigId.get(String(errback.target));
        if (candidate && candidate.kind !== 'unknown') errbackNode = candidate;
      }
      if (!errbackNode) {
        const errEdge = node.outgoing.find(function (edge) {
          return edge.kind === 'errback' &&
            edge.to.kind !== 'unknown' &&
            str(edge.raw.binding, 'static') !== 'unbound' &&
            edge.raw.certainty !== 'unknown';
        });
        if (errEdge) errbackNode = errEdge.to;
      }
      const loopBack = raw.loopBack === true ||
        !!(scheduleEdge && targetNode && targetNode.key === scheduleEdge.from.key);
      const unbound = binding === 'unbound' || !targetNode;
      const pag = isObj(raw.pagination) ? raw.pagination : null;
      const basis = pag && Array.isArray(pag.basis)
        ? pag.basis.map(function (item) { return str(item); }).filter(Boolean)
        : [];
      const paginationCandidate = !!(pag && pag.candidate === true && basis.length > 0);
      const urlInfo = isObj(raw.url) ? raw.url : {};
      const urlText = str(urlInfo.expression || urlInfo.literal || raw.url, '');
      const api = str(raw.api, 'request');
      const info = {
        api: api,
        urlText: urlText,
        callbackExpression: str(callback.expression, ''),
        callbackBinding: binding,
        targetNode: targetNode,
        errbackExpression: errback ? str(errback.expression, '') : '',
        errbackNode: errbackNode,
        scheduleEdge: scheduleEdge,
        loopBack: loopBack,
        unbound: unbound,
        pagination: pag,
        paginationBasis: basis,
        paginationCandidate: paginationCandidate
      };
      node.reqInfo = info;
      return info;
    }

    function isRequestScheduledFromEntry(node) {
      return node.incoming.some(function (edge) {
        return edge.kind === 'schedule' && edge.from.kind === 'entry';
      });
    }

    let primaryRequest = null;
    (function findPrimaryRequest() {
      const requests = nodes.filter(function (node) { return node.kind === 'request'; });
      if (!requests.length) return;
      const entryScheduled = requests.filter(isRequestScheduledFromEntry);
      const pool = (entryScheduled.length ? entryScheduled : requests).slice().sort(function (a, b) {
        const ea = a.incoming.find(function (edge) { return edge.kind === 'schedule'; });
        const eb = b.incoming.find(function (edge) { return edge.kind === 'schedule'; });
        const oa = ea ? ea.idx : Number.MAX_SAFE_INTEGER;
        const ob = eb ? eb.idx : Number.MAX_SAFE_INTEGER;
        return oa - ob || a.idx - b.idx;
      });
      const boundForward = pool.find(function (node) {
        const info = getRequestInfo(node);
        return !info.loopBack && !info.unbound;
      });
      const forward = pool.find(function (node) { return !getRequestInfo(node).loopBack; });
      primaryRequest = boundForward || forward || pool[0] || null;
    })();

    const LAYOUT = {
      colGap: 32,
      layerGapMin: 64,
      layerGapMax: 112,
      laneStep: 8,
      gutterOffset: 22,
      gutterStep: 11,
      sidePad: 36,
      fitTopPad: 72,
      fitTopPadWithBar: 140,
      fitBottomPad: 84,
      focusTopPad: 116,
      focusBottomPad: 84,
      focusContentBudget: 800,
      minFitW: 720,
      minFitH: 520
    };

    function isSharedHelperNode(node) {
      if (!node || node.kind !== 'function') return false;
      if (isPlaywrightSyncFunction(node) || isPlaywrightAsyncFunction(node) || isDrissionSyncFunction(node)) return false;
      let callers = 0;
      let structuralIncoming = false;
      node.incoming.forEach(function (edge) {
        if (edge.from.key === node.key) return;
        if (edge.kind === 'call') callers += 1;
        else structuralIncoming = true;
      });
      return !structuralIncoming && callers >= 2;
    }

    // Deterministic layered layout:
    // schedule -> request -> success/errback callback -> next source_order/call/yield/memory stage.
    // Feedback/pagination loopbacks and backward calls are removed before longest-path layering;
    // shared helpers take the earliest caller stage (min layer + 1) so later callers never create a fake stage.
    function computeFlowLayout() {
      if (!nodes.length) {
        return {
          layers: [], rowsMeta: [], orderedNodes: [], layerOf: new Map(), rowOf: new Map(),
          plans: new Map(), focusInfo: null, bounds: null
        };
      }
      const feedbackKeys = new Set();
      edges.forEach(function (edge) {
        if (edge.from.key === edge.to.key) return;
        if (edge.kind === 'callback' && edge.from.kind === 'request' && getRequestInfo(edge.from).loopBack) {
          feedbackKeys.add(edge.key);
        }
      });

      // Conservative cycle breaking: deterministic DFS names back edges as feedback, preserving DAG proof.
      const adj = new Map();
      nodes.forEach(function (node) { adj.set(node.key, []); });
      edges.forEach(function (edge) {
        if (edge.from.key === edge.to.key || feedbackKeys.has(edge.key)) return;
        adj.get(edge.from.key).push(edge);
      });
      const visitState = new Map();
      const rootOrder = nodes.slice().sort(function (a, b) {
        const ae = a.kind === 'entry' ? 0 : 1;
        const be = b.kind === 'entry' ? 0 : 1;
        return ae - be || a.idx - b.idx;
      });
      function visit(startKey) {
        const stack = [{ key: startKey, next: 0 }];
        visitState.set(startKey, 1);
        while (stack.length) {
          const frame = stack[stack.length - 1];
          const list = adj.get(frame.key) || [];
          if (frame.next >= list.length) {
            visitState.set(frame.key, 2);
            stack.pop();
            continue;
          }
          const edge = list[frame.next];
          frame.next += 1;
          const targetState = visitState.get(edge.to.key) || 0;
          if (targetState === 1) feedbackKeys.add(edge.key);
          else if (targetState === 0) {
            visitState.set(edge.to.key, 1);
            stack.push({ key: edge.to.key, next: 0 });
          }
        }
      }
      rootOrder.forEach(function (node) {
        if (!visitState.get(node.key)) visit(node.key);
      });

      const sharedHelpers = new Set();
      nodes.forEach(function (node) {
        if (isSharedHelperNode(node)) sharedHelpers.add(node.key);
      });

      const forwardAdj = new Map();
      const indeg = new Map();
      nodes.forEach(function (node) {
        forwardAdj.set(node.key, []);
        indeg.set(node.key, 0);
      });
      edges.forEach(function (edge) {
        if (edge.from.key === edge.to.key || feedbackKeys.has(edge.key)) return;
        forwardAdj.get(edge.from.key).push(edge);
        indeg.set(edge.to.key, indeg.get(edge.to.key) + 1);
      });
      const queue = [];
      nodes.forEach(function (node) {
        if (indeg.get(node.key) === 0) queue.push(node);
      });
      function insertQueueNode(target) {
        const te = target.kind === 'entry' ? 0 : 1;
        let pos = queue.length;
        for (let i = 0; i < queue.length; i += 1) {
          const q = queue[i];
          const qe = q.kind === 'entry' ? 0 : 1;
          if (te < qe || (te === qe && target.idx < q.idx)) { pos = i; break; }
        }
        queue.splice(pos, 0, target);
      }
      queue.sort(function (a, b) {
        const ae = a.kind === 'entry' ? 0 : 1;
        const be = b.kind === 'entry' ? 0 : 1;
        return ae - be || a.idx - b.idx;
      });
      const layerOf = new Map();
      while (queue.length) {
        const node = queue.shift();
        let layer = 0;
        if (sharedHelpers.has(node.key)) {
          let minParent = Infinity;
          node.incoming.forEach(function (edge) {
            if (edge.from.key === node.key || feedbackKeys.has(edge.key) || !layerOf.has(edge.from.key)) return;
            minParent = Math.min(minParent, layerOf.get(edge.from.key) + 1);
          });
          layer = Number.isFinite(minParent) ? minParent : 0;
        } else {
          let maxParent = -1;
          node.incoming.forEach(function (edge) {
            if (edge.from.key === node.key || feedbackKeys.has(edge.key) || !layerOf.has(edge.from.key)) return;
            maxParent = Math.max(maxParent, layerOf.get(edge.from.key) + 1);
          });
          layer = maxParent >= 0 ? maxParent : 0;
        }
        if (node.kind === 'entry' && node.incoming.every(function (e) {
          return e.from.key === node.key || feedbackKeys.has(e.key);
        })) {
          layer = 0;
        }
        layerOf.set(node.key, layer);
        forwardAdj.get(node.key).forEach(function (edge) {
          const next = indeg.get(edge.to.key) - 1;
          indeg.set(edge.to.key, next);
          if (next === 0) insertQueueNode(byKey.get(edge.to.key));
        });
      }
      nodes.forEach(function (node) {
        if (!layerOf.has(node.key)) layerOf.set(node.key, 0);
      });
      let maxLayer = 0;
      layerOf.forEach(function (value) { if (value > maxLayer) maxLayer = value; });
      const layers = [];
      for (let li = 0; li <= maxLayer; li += 1) layers.push([]);
      nodes.forEach(function (node) { layers[layerOf.get(node.key)].push(node); });

      // Row ordering + horizontal packing around parent barycenters.
      const desiredX = new Map();
      const orderIndex = new Map();
      layers.forEach(function (layer, li) {
        layer.forEach(function (node) {
          let total = 0;
          let count = 0;
          let minEdge = Number.MAX_SAFE_INTEGER;
          if (li === 0) {
            desiredX.set(node.key, 0);
          } else {
            node.incoming.forEach(function (edge) {
              if (edge.from.key === node.key || feedbackKeys.has(edge.key)) return;
              if (!layerOf.has(edge.from.key) || layerOf.get(edge.from.key) >= li) return;
              const parent = edge.from;
              if (!parent.box) return;
              total += parent.box.cx;
              count += 1;
              if (edge.idx < minEdge) minEdge = edge.idx;
            });
            desiredX.set(node.key, count ? total / count : 0);
          }
          node._orderMinEdge = minEdge;
        });
        layer.sort(function (a, b) {
          const da = desiredX.get(a.key), db = desiredX.get(b.key);
          if (Math.abs(da - db) > 0.5) return da - db;
          if (a.kind === 'request' && b.kind === 'request') {
            const la = getRequestInfo(a).loopBack ? 0 : 1;
            const lb = getRequestInfo(b).loopBack ? 0 : 1;
            if (la !== lb) return la - lb;
          }
          const ea = a._orderMinEdge !== undefined ? a._orderMinEdge : Number.MAX_SAFE_INTEGER;
          const eb = b._orderMinEdge !== undefined ? b._orderMinEdge : Number.MAX_SAFE_INTEGER;
          if (ea !== eb) return ea - eb;
          return a.idx - b.idx;
        });
        // Keep a shared helper on the same row between its same-layer callers so helper calls stay direct.
        for (let hi = 0; hi < layer.length; hi += 1) {
          const helper = layer[hi];
          if (!sharedHelpers.has(helper.key)) continue;
          const callers = [];
          helper.incoming.forEach(function (edge) {
            if (edge.kind !== 'call' || edge.from.key === helper.key) return;
            if (layer.indexOf(edge.from) !== -1 && callers.indexOf(edge.from) === -1) callers.push(edge.from);
          });
          if (callers.length < 2) continue;
          const positions = [];
          layer.forEach(function (node, idx) {
            if (node.key === helper.key || callers.indexOf(node) !== -1) positions.push(idx);
          });
          if (positions.length !== callers.length + 1) continue;
          callers.sort(function (a, b) { return a.idx - b.idx; });
          const mid = Math.floor(callers.length / 2);
          const sequence = callers.slice(0, mid).concat([helper], callers.slice(mid));
          positions.forEach(function (pos, idx) { layer[pos] = sequence[idx]; });
        }
        const dimsList = layer.map(function (node) { return nodeDimensions(node.category); });
        const totalW = dimsList.reduce(function (sum, dims) { return sum + dims.w; }, 0) +
          LAYOUT.colGap * Math.max(0, layer.length - 1);
        const meanDesired = layer.length
          ? layer.reduce(function (sum, node) { return sum + desiredX.get(node.key); }, 0) / layer.length
          : 0;
        let cursor = meanDesired - totalW / 2;
        let prevCenter = -Infinity;
        let prevW = 0;
        layer.forEach(function (node, idx) {
          const dims = dimsList[idx];
          let cx = cursor + dims.w / 2;
          const minCenter = prevCenter + prevW / 2 + dims.w / 2 + LAYOUT.colGap;
          if (idx > 0 && cx < minCenter) cx = minCenter;
          node.box = {
            cx: cx,
            cy: 0,
            w: dims.w,
            h: dims.h,
            left: cx - dims.w / 2,
            right: cx + dims.w / 2,
            top: 0,
            bottom: dims.h
          };
          prevCenter = cx;
          prevW = dims.w;
          cursor = cx + dims.w / 2 + LAYOUT.colGap;
        });
      });

      // Center whole diagram horizontally around 0.
      (function centerDiagram() {
        let minX = Infinity, maxX = -Infinity;
        nodes.forEach(function (node) {
          minX = Math.min(minX, node.box.left);
          maxX = Math.max(maxX, node.box.right);
        });
        if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return;
        const shift = -(minX + maxX) / 2;
        if (Math.abs(shift) < 0.01) return;
        nodes.forEach(function (node) {
          node.box.cx += shift;
          node.box.left += shift;
          node.box.right += shift;
        });
      })();

      const rowOf = new Map();
      layers.forEach(function (layer, li) {
        layer.forEach(function (node, ri) {
          orderIndex.set(node.key, ri);
          rowOf.set(node.key, { layer: li, row: ri, count: layer.length });
        });
      });
      function isExtreme(node, side) {
        const li = layerOf.get(node.key);
        const row = layers[li] || [];
        if (side === 'left') {
          return row.every(function (other) { return other.key === node.key || other.box.left >= node.box.left - 0.01; });
        }
        return row.every(function (other) { return other.key === node.key || other.box.right <= node.box.right + 0.01; });
      }

      const plans = new Map();
      const gapLaneCounts = layers.length > 1 ? new Array(layers.length - 1).fill(0) : [];
      function bumpGap(g) {
        if (g >= 0 && g < gapLaneCounts.length) gapLaneCounts[g] += 1;
      }
      edges.forEach(function (edge) {
        const fromLayer = layerOf.get(edge.from.key);
        const toLayer = layerOf.get(edge.to.key);
        const plan = { type: 'gap', side: null, fromLayer: fromLayer, toLayer: toLayer };
        if (edge.from.key === edge.to.key) {
          plan.type = 'self';
        } else if (isOwnershipEdge(edge)) {
          plan.type = 'ownership';
          plan.side = 'left';
        } else if (feedbackKeys.has(edge.key)) {
          if (edge.kind === 'errback') { plan.type = 'errback'; plan.side = 'left'; }
          else if (edge.kind === 'call' && !(toLayer <= fromLayer)) { plan.type = 'call'; plan.side = 'left'; }
          else if (edge.kind === 'call') { plan.type = 'backcall'; plan.side = 'left'; }
          else { plan.type = 'feedback'; plan.side = 'left'; }
        } else if (toLayer < fromLayer) {
          if (edge.kind === 'errback') { plan.type = 'errback'; plan.side = 'left'; }
          else if (edge.kind === 'call') { plan.type = 'backcall'; plan.side = 'left'; }
          else { plan.type = 'feedback'; plan.side = 'left'; }
        } else if (toLayer === fromLayer) {
          if (edge.kind === 'call') {
            plan.type = 'helperSide';
            const row = layers[fromLayer];
            const ia = row.indexOf(edge.from), ib = row.indexOf(edge.to);
            plan.sameRowDirect = ia >= 0 && ib >= 0 && Math.abs(ia - ib) === 1;
            if (!plan.sameRowDirect) plan.side = edge.to.box.cx >= edge.from.box.cx ? 'right' : 'left';
          } else if (edge.kind === 'errback') {
            plan.type = 'errback';
            plan.side = 'left';
          } else {
            plan.type = 'feedback';
            plan.side = 'left';
          }
        } else if (toLayer === fromLayer + 1) {
          plan.type = 'gap';
        } else if (edge.kind === 'errback') {
          plan.type = 'errback';
          plan.side = (isExtreme(edge.to, 'right') && edge.to.box.cx > edge.from.box.cx) ? 'right' : 'left';
        } else {
          plan.type = 'skip';
          plan.side = edge.to.box.cx >= edge.from.box.cx ? 'right' : 'left';
        }

        if (plan.type === 'gap') {
          bumpGap(fromLayer);
        } else if (plan.side) {
          plan.fromDirect = isExtreme(edge.from, plan.side);
          plan.toDirect = isExtreme(edge.to, plan.side);
          const downward = fromLayer < toLayer;
          const upward = fromLayer > toLayer;
          const sameRow = fromLayer === toLayer;
          if (!plan.fromDirect) {
            if (upward) bumpGap(fromLayer - 1);
            else bumpGap(fromLayer);
          }
          if (!plan.toDirect) {
            if (downward) bumpGap(toLayer - 1);
            else bumpGap(toLayer);
          }
          if (plan.type === 'helperSide' && !plan.sameRowDirect) {
            // Same-row detour below the row: needs one lane in the gap below (or above at last row).
            bumpGap(fromLayer < gapLaneCounts.length ? fromLayer : fromLayer - 1);
          }
        }
        plans.set(edge.key, plan);
      });

      const gapHeights = gapLaneCounts.map(function (lanes) {
        return clamp(32 + lanes * LAYOUT.laneStep + 18, LAYOUT.layerGapMin, LAYOUT.layerGapMax);
      });
      const rowsMeta = [];
      let cursorY = 0;
      layers.forEach(function (layer, li) {
        const rowH = layer.length
          ? Math.max.apply(null, layer.map(function (node) { return node.box.h; }))
          : 0;
        const gapBefore = li === 0 ? 0 : gapHeights[li - 1];
        const top = cursorY;
        layer.forEach(function (node) {
          node.box.top = top + (rowH - node.box.h) / 2;
          node.box.bottom = node.box.top + node.box.h;
          node.box.cy = top + rowH / 2;
        });
        rowsMeta.push({
          index: li,
          top: top,
          bottom: top + rowH,
          center: top + rowH / 2,
          height: rowH,
          gapBefore: gapBefore,
          gapAfter: li < gapHeights.length ? gapHeights[li] : 0,
          nodes: layer
        });
        cursorY = top + rowH + (li < gapHeights.length ? gapHeights[li] : 0);
      });

      // Default readable focus region: top main-chain layers within a bounded height budget.
      let focusInfo = null;
      if (layers.length > 1) {
        const focusKeys = new Set();
        let usedBottom = 0;
        layers.forEach(function (layer, li) {
          if (!layer.length) return;
          const nextBottom = rowsMeta[li].bottom;
          if (li > 0 && nextBottom > LAYOUT.focusContentBudget) return;
          layer.forEach(function (node) { focusKeys.add(node.key); });
          usedBottom = nextBottom;
        });
        if (focusKeys.size > 0 && focusKeys.size < nodes.length) {
          focusInfo = { keys: focusKeys, bottom: usedBottom, layerCount: 0 };
          layers.forEach(function (layer, li) {
            if (layer.length && layer.every(function (node) { return focusKeys.has(node.key); })) focusInfo.layerCount = li + 1;
          });
        }
      }

      const orderedNodes = [];
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      layers.forEach(function (layer) {
        layer.forEach(function (node) {
          orderedNodes.push(node);
          minX = Math.min(minX, node.box.left);
          maxX = Math.max(maxX, node.box.right);
          minY = Math.min(minY, node.box.top);
          maxY = Math.max(maxY, node.box.bottom);
        });
      });
      return {
        layers: layers,
        rowsMeta: rowsMeta,
        orderedNodes: orderedNodes,
        layerOf: layerOf,
        rowOf: rowOf,
        plans: plans,
        gapHeights: gapHeights,
        focusInfo: focusInfo,
        bounds: Number.isFinite(minX) ? { minX: minX, maxX: maxX, minY: minY, maxY: maxY } : null
      };
    }

    const layoutInfo = computeFlowLayout();

    const orderedNodes = layoutInfo.orderedNodes;
    const edgeByKey = new Map();
    edges.forEach(function (edge) { edgeByKey.set(edge.key, edge); });
    const defaultNode = orderedNodes.find(function (node) { return node.kind === 'entry'; }) ||
      orderedNodes[0] || null;
    const defaultFocusRoot = defaultNode;
    const focusMode = orderedNodes.length > FOCUS_THRESHOLD;

    const filePaths = [];
    (function buildFilePaths() {
      const seen = new Set();
      sourceMap.forEach(function (value, p) {
        if (!seen.has(p)) { seen.add(p); filePaths.push(p); }
      });
      orderedNodes.forEach(function (node) {
        if (node.path && !seen.has(node.path)) { seen.add(node.path); filePaths.push(node.path); }
      });
    })();

    function detailsFor(node) {
      if (node.detailsComputed) return node.detailsInfo;
      node.detailsComputed = true;
      const raw = own(detailsMap, node.id);
      if (!isObj(raw)) {
        node.detailsInfo = null;
        return null;
      }
      const steps = [];
      const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
      rawSteps.forEach(function (rawStep, idx) {
        if (!isObj(rawStep)) return;
        const stepId = rawStep.id !== undefined && rawStep.id !== null ? String(rawStep.id) : 's' + idx;
        const anchor = rawStep.anchor;
        const ownPath = isObj(anchor) ? normPath(anchor.path) : null;
        const stepLines = ownPath ? getLines(ownPath) : null;
        const anchorInfo = validateAnchor(anchor, ownPath || '', stepLines);
        steps.push({
          id: stepId,
          kind: str(rawStep.kind, 'step'),
          label: str(rawStep.label, str(rawStep.source, '')),
          source: str(rawStep.source, str(rawStep.label, '')),
          anchorRaw: anchor,
          anchorInfo: anchorInfo
        });
      });
      const stepIds = new Set(steps.map(function (step) { return step.id; }));
      const flowEdges = [];
      const rawStepEdges = Array.isArray(raw.edges) ? raw.edges : [];
      rawStepEdges.forEach(function (rawEdge) {
        if (!isObj(rawEdge)) return;
        const from = rawEdge.from !== undefined && rawEdge.from !== null ? String(rawEdge.from) : '';
        const to = rawEdge.to !== undefined && rawEdge.to !== null ? String(rawEdge.to) : '';
        flowEdges.push({
          from: from,
          to: to,
          kind: str(rawEdge.kind, 'unknown'),
          fromKnown: stepIds.has(from),
          toKnown: stepIds.has(to)
        });
      });
      const diagnostics = Array.isArray(raw.diagnostics)
        ? raw.diagnostics.filter(isObj).map(function (item) { return str(item.message || item.code || '诊断'); })
        : [];
      const info = {
        raw: raw,
        steps: steps,
        edges: flowEdges,
        precision: str(raw.precision, ''),
        entry: str(raw.entry, ''),
        diagnostics: diagnostics
      };
      node.detailsInfo = info;
      return info;
    }

    function reasonText(reason) {
      const value = str(reason, '');
      if (!value) return '未静态绑定 · 不猜测运行目标';
      if (value === 'local_variable_or_parameter') return '本地变量或参数 · 未静态绑定';
      return value + ' · 未静态绑定';
    }

    function explicitClassMethodHint(raw, fullTitle) {
      if (!isObj(raw)) return null;
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      const qual = typeof raw.qualname === 'string' ? raw.qualname.trim() : '';
      let owner = typeof raw.className === 'string' ? raw.className.trim() : '';
      let leaf = '';
      // Local/comprehension scopes and exception symbols are not proof of a class method.
      if (/[<>\s]/.test(qual)) return null;
      if (qual) {
        const dot = qual.lastIndexOf('.');
        if (dot > 0) {
          const qualOwner = qual.slice(0, dot);
          const qualLeaf = qual.slice(dot + 1);
          if (qualLeaf && (!name || name === qualLeaf) && (fullTitle === qual || fullTitle === qualOwner + '.' + qualLeaf)) {
            leaf = qualLeaf;
            if (!owner) owner = qualOwner;
          }
        }
      }
      if (!leaf && owner && name && fullTitle === name) leaf = name;
      if (!leaf || !owner) return null;
      // Only shorten explicit class/qualified metadata; local scopes and arbitrary titles stay untouched.
      if (/[<>\s]/.test(owner) || /[<>\s]/.test(leaf)) return null;
      return { leaf: leaf, owner: owner };
    }

    function getNodeView(node) {
      if (node.viewInfo) return node.viewInfo;
      const raw = node.raw;
      const info = node.anchorInfo;
      const lineMeta = info.ok ? formatSpan(info) : '锚点无效';
      const path = node.path || '路径未知';
      const semanticMeta = semanticMetaFor(node);
      const scriptMeta = browserScriptMeta(node);
      const semanticPath = managedPath(node.path) || '路径未知';
      const semanticLineMeta = info.ok && managedPath(info.path) ? formatSpan(info) : '锚点无效';
      let kicker = CATEGORY_LABELS[node.category];
      let title = node.id;
      let line1 = '';
      let line2 = '';
      let badge = CATEGORY_LABELS[node.category];
      let badgeTone = 'neutral';
      let typeLabel = CATEGORY_LABELS[node.category];
      let searchName = title;
      let cardTitle = '';
      let ownerHint = '';
      let semanticNote = '';
      let apiId = '';
      let rule = '';

      if (node.category === 'entry' || node.category === 'function') {
        const playwrightSyncRule = playwrightSyncRuleOf(node);
        const playwrightAsyncRule = playwrightAsyncRuleOf(node);
        const playwrightRule = playwrightSyncRule || playwrightAsyncRule;
        const playwrightFn = playwrightRule !== '';
        const playwrightAsyncFn = playwrightAsyncRule !== '';
        const drissionRule = drissionFunctionRuleOf(node);
        const drissionFn = drissionRule !== '';
        const semanticFn = playwrightFn || drissionFn;
        rule = playwrightRule || drissionRule;
        kicker = node.category === 'entry'
          ? (raw.isSpider ? 'Spider 入口' : '入口函数')
          : (playwrightAsyncFn ? PLAYWRIGHT_ASYNC_FUNCTION_LABEL
            : (playwrightSyncRule ? '函数 · 含 Playwright 操作'
              : (drissionFn ? '函数 · 含 DrissionPage 操作' : '函数')));
        title = semanticFn
          ? (str(raw.qualname || raw.name, '') || '函数')
          : str(raw.qualname || raw.name || raw.title || node.id, node.id);
        line1 = semanticFn ? (semanticPath + ' · ' + semanticLineMeta) : (path + ' · ' + lineMeta);
        typeLabel = node.category === 'entry' ? '入口' : (playwrightAsyncFn ? PLAYWRIGHT_ASYNC_FUNCTION_LABEL : '函数');
        if (playwrightAsyncFn) {
          semanticNote = PLAYWRIGHT_ASYNC_SEMANTIC_NOTE;
          badge = '异步函数';
          badgeTone = 'neutral';
        } else if (playwrightSyncRule) {
          semanticNote = '含 Playwright 操作的普通函数';
          badge = '含 Playwright 操作';
          badgeTone = 'neutral';
        } else if (drissionFn) {
          semanticNote = '含 DrissionPage 操作的普通函数';
          badge = '含 DrissionPage 操作';
          badgeTone = 'neutral';
        } else if (node.incoming.some(function (edge) { return edge.kind === 'errback'; })) {
          badge = '失败回调';
          badgeTone = 'errback';
        } else if (node.category === 'entry') {
          badge = '入口';
          badgeTone = 'accent';
        } else if (hasBoundCallbackIncoming(node)) {
          badge = '成功回调';
          badgeTone = 'callback';
        } else if (Array.isArray(raw.roles) && raw.roles.indexOf('called') !== -1) {
          badge = '被调用';
          badgeTone = 'neutral';
        } else {
          badge = '函数';
          badgeTone = 'neutral';
        }
        searchName = title;
        if (!semanticFn) {
          const classHint = explicitClassMethodHint(raw, title);
          if (classHint) {
            cardTitle = classHint.leaf;
            ownerHint = classHint.owner;
            kicker = '类 · ' + ownerHint;
          }
        }
      } else if (node.kind === 'browser_script') {
        // 顶层脚本/直接启动块只展示固定入口语义与受管路径/行号，不读取 raw 描述字段。
        if (scriptMeta) {
          rule = ruleOf(raw);
          kicker = scriptMeta.kicker;
          typeLabel = scriptMeta.typeLabel;
          title = scriptMeta.typeLabel;
          line1 = semanticPath + ' · ' + semanticLineMeta;
          line2 = scriptMeta.cardLine;
          badge = scriptMeta.badge;
          badgeTone = scriptMeta.badgeTone;
          semanticNote = scriptMeta.semantic;
          searchName = scriptMeta.typeLabel;
        } else {
          kicker = '脚本类型 · 未识别规则';
          typeLabel = '未知脚本类型';
          title = '未识别的脚本规则';
          line1 = semanticPath + ' · ' + semanticLineMeta;
          line2 = '';
          badge = '未知类型';
          badgeTone = 'unknown';
          semanticNote = '未识别的脚本规则';
          searchName = title;
        }
      } else if (semanticMeta) {
        const pwAsyncAction = isPlaywrightAsyncActionNode(node);
        const pwActionRule = playwrightActionRuleOf(node);
        if (isDrissionFlowNode(node)) rule = drissionRuleOf(raw);
        else if (pwAsyncAction) {
          rule = pwActionRule && PLAYWRIGHT_ASYNC_ACTION_RULES.has(pwActionRule)
            ? pwActionRule
            : 'playwright_async_flow';
        }
        kicker = semanticMeta.kicker;
        typeLabel = pwAsyncAction ? 'Playwright 异步 · ' + semanticMeta.typeLabel : semanticMeta.typeLabel;
        title = semanticMeta.typeLabel;
        line2 = semanticMeta.cardLine;
        badge = pwAsyncAction ? 'Playwright 异步' : semanticMeta.badge;
        badgeTone = semanticMeta.badgeTone;
        semanticNote = pwAsyncAction
          ? 'Playwright 异步 · ' + semanticMeta.semantic + ' · ' + PLAYWRIGHT_ASYNC_AWAIT_NOTE
          : semanticMeta.semantic;
        if (node.kind === 'browser_return') {
          // 返回动作不展示原始 api token；非公开内部标识一律不出现在摘要。
          apiId = '';
          line1 = semanticPath + ' · ' + semanticLineMeta;
          searchName = semanticMeta.typeLabel;
        } else if (PLAYWRIGHT_NODE_KINDS.has(node.kind)) {
          // 只有与来源规则匹配的公开方法名可以显示；无公开标识时回退固定动作名。
          if (isDrissionFlowNode(node)) {
            apiId = safeDrissionApiId(node, node.kind);
          } else {
            apiId = safePlaywrightApiId(node, node.kind);
          }
          if (apiId) title = apiId;
          line1 = semanticPath + ' · ' + semanticLineMeta;
          searchName = apiId ? semanticMeta.typeLabel + ' · ' + apiId : semanticMeta.typeLabel;
        } else {
          // yield_item / persistence_write 使用固定中文短标签，返回/产出不展示 API。
          apiId = '';
          line1 = semanticPath + ' · ' + semanticLineMeta;
          searchName = semanticMeta.typeLabel;
        }
      } else if (node.category === 'request') {
        const req = getRequestInfo(node);
        kicker = '请求 · ' + req.api;
        title = req.loopBack ? '回到当前回调' : str(raw.title, '请求').split(' · ')[0];
        typeLabel = '请求';
        line1 = req.api + '(' + (req.urlText || '?') + ')';
        if (req.unbound) {
          line2 = path + ':' + (info.ok ? info.startLine : '?') + ' · 回调未绑定';
        } else if (req.loopBack) {
          line2 = path + ':' + (info.ok ? info.startLine : '?') + ' · 经 Scheduler 回调';
        } else {
          line2 = path + ':' + (info.ok ? info.startLine : '?') + ' · 经 Scheduler 回调';
        }
        if (primaryRequest && primaryRequest.key === node.key) {
          badge = '主请求';
          badgeTone = 'accent';
        } else if (req.paginationCandidate) {
          badge = '分页候选';
          badgeTone = 'callback';
        } else if (req.unbound) {
          badge = '未绑定';
          badgeTone = 'unknown';
        } else if (req.loopBack) {
          badge = '回到当前回调';
          badgeTone = 'callback';
        } else {
          badge = '请求';
          badgeTone = 'neutral';
        }
        searchName = title + ' · ' + req.api;
      } else if (node.category === 'memory') {
        kicker = '写入内存';
        typeLabel = '写入内存';
        title = str(raw.container || raw.name || raw.title || node.id, node.id);
        line1 = [str(raw.containerKind), str(raw.containerScope), str(raw.api)].filter(Boolean).join(' · ') || '内存容器';
        line2 = path + ':' + (info.ok ? info.startLine : '?') + ' · ' +
          (raw.persistent === false ? '非持久化' : '静态证据');
        badge = raw.persistent === false ? '非入库' : '写入内存';
        badgeTone = 'memory';
        semanticNote = '写入内存（仅内存容器修改，不声称入库）';
        searchName = title + ' · 写入内存';
      } else if (node.category === 'unknown') {
        kicker = '未知目标';
        typeLabel = '未知目标';
        title = str(raw.role || '目标') + ' · ' + str(raw.expression || raw.name || '未绑定');
        line1 = reasonText(raw.reason);
        line2 = path + ':' + (info.ok ? info.startLine : '?') + ' · 目标未知';
        badge = '未知';
        badgeTone = 'unknown';
        semanticNote = '未知目标';
        searchName = title;
      } else {
        kicker = '类型 · ' + node.kind;
        typeLabel = '未知类型 · ' + node.kind;
        title = str(raw.name || raw.title || node.id, node.id);
        line1 = path + ' · ' + lineMeta;
        line2 = str(raw.why, '未知节点类型');
        badge = '未知类型';
        badgeTone = 'unknown';
        semanticNote = '未知类型 · ' + node.kind;
        searchName = title;
      }

      const view = {
        kicker: kicker,
        title: title,
        cardTitle: cardTitle || title,
        ownerHint: ownerHint,
        line1: line1,
        line2: line2,
        badge: badge,
        badgeTone: badgeTone,
        typeLabel: typeLabel,
        semanticNote: semanticNote,
        searchName: searchName,
        lineMeta: lineMeta,
        apiId: apiId,
        rule: rule
      };
      node.viewInfo = view;
      return view;
    }

    function edgeLabelInfo(edge) {
      let info;
      if (edge.kind === 'callback') {
        const bind = str(edge.raw.binding, '');
        const unknown = bind === 'unbound' || edge.to.kind === 'unknown' || edge.raw.certainty === 'unknown';
        if (unknown) info = { lines: ['回调未绑定'], tone: 'unknown' };
        else if (edge.from.kind === 'request' && getRequestInfo(edge.from).loopBack) {
          const req = getRequestInfo(edge.from);
          const lines = ['回到当前回调'];
          if (req.paginationCandidate) lines.push('分页候选');
          info = { lines: lines, tone: 'callback' };
        } else info = { lines: ['成功回调'], tone: 'callback' };
      } else if (edge.kind === 'errback') info = { lines: ['失败回调'], tone: 'errback' };
      else if (edge.kind === 'schedule') info = { lines: ['提交调度'], tone: 'schedule' };
      else if (edge.kind === 'call') info = { lines: ['调用'], tone: 'call' };
      else if (edge.kind === 'memory_write') info = { lines: ['写入内存'], tone: 'memory' };
      else {
        const meta = edgeKindMetaFor(edge);
        info = meta
          ? { lines: meta.lines.slice(), tone: meta.tone, tip: meta.tip }
          : { lines: ['未知关系 · ' + (edge.kind || '未标注')], tone: 'unknown' };
      }
      // 画面短标签：静态归属边重复目标节点语义，只写“静态归属”，完整语义保留在 title/详情。
      info.screenLines = isOwnershipEdge(edge) ? ['静态归属'] : info.lines.slice();
      return info;
    }

    function isOwnershipEdge(edge) {
      if (!edge || !edge.from || !edge.to || edge.from.key === edge.to.key) return false;
      if (edge.from.kind === 'request') return false;
      if (edge.kind !== edge.to.kind) return false;
      const meta = semanticNodeMeta(edge.to.kind);
      const actionNode = (meta && meta.category === 'action') ||
        isDrissionFlowNode(edge.to) ||
        playwrightActionRuleOf(edge.to) !== '' ||
        isPlaywrightAsyncActionNode(edge.to);
      return actionNode;
    }

    function edgeScreenLabel(edge) {
      const info = edgeLabelInfo(edge);
      const sourceLines = info.screenLines && info.screenLines.length ? info.screenLines : info.lines;
      const fontSize = 11;
      const lineHeight = 14;
      const shownLines = sourceLines.map(function (line) { return fitText(line, 190, fontSize); });
      const maxUnits = Math.max.apply(null, shownLines.map(function (line) { return textWidthPx(line, fontSize); }));
      const bgW = Math.max(36, maxUnits + 16);
      const bgH = shownLines.length * lineHeight + 7;
      return { info: info, lines: shownLines, bgW: bgW, bgH: bgH };
    }

    function viewOf(node) {
      if (!node.viewInfo) node.viewInfo = getNodeView(node);
      return node.viewInfo;
    }

    const notices = (function buildNotices() {
      const list = [];
      if (versionMismatch) {
        list.push({
          tone: 'danger',
          text: '版本不一致：snapshot.versionId=' + snapVersion + '，graph.versionId=' + graphVersion +
            '；已停用源码行反向定位与锚点高亮。'
        });
      }
      if (!orderedNodes.length) {
        list.push({ tone: 'info', text: '快照中没有可渲染的节点。' });
      }
      if (hasPlaywrightLimit && orderedNodes.length) {
        list.push({ tone: 'info', text: PLAYWRIGHT_LIMIT_TEXT });
      }
      if (hasPlaywrightAsyncLimit && orderedNodes.length) {
        list.push({ tone: 'info', text: PLAYWRIGHT_ASYNC_LIMIT_TEXT });
      }
      if (hasDrissionLimit && orderedNodes.length) {
        list.push({ tone: 'info', text: DRISSION_LIMIT_TEXT });
      }
      if (skippedEdges.length) {
        const sample = skippedEdges.slice(0, 3).map(function (edge) { return edge.id; }).join('、');
        list.push({
          tone: 'warn',
          text: skippedEdges.length + ' 条边端点缺失，未绘制' + (sample ? '（' + sample + (skippedEdges.length > 3 ? ' 等' : '') + '）' : '') + '。'
        });
      }
      const unknownKindEdges = edges.filter(function (edge) { return !KNOWN_EDGE_KINDS.has(edge.kind); });
      if (unknownKindEdges.length) {
        const kinds = Array.from(new Set(unknownKindEdges.map(function (edge) { return edge.kind || '未标注'; })));
        list.push({
          tone: 'warn',
          text: unknownKindEdges.length + ' 条未知关系按虚线显示：' + kinds.slice(0, 4).join('、') + '。'
        });
      }
      const invalidAnchorNodes = orderedNodes.filter(function (node) { return !node.anchorInfo.ok; });
      if (invalidAnchorNodes.length) {
        const names = invalidAnchorNodes.slice(0, 3).map(function (node) { return viewOf(node).searchName; }).join('、');
        list.push({
          tone: 'warn',
          text: invalidAnchorNodes.length + ' 个节点锚点无效，源码不跳转：' + names + (invalidAnchorNodes.length > 3 ? ' 等' : '') + '。'
        });
      }
      const missingSourcePaths = Array.from(new Set(orderedNodes.map(function (node) {
        const view = viewOf(node);
        return isSafeSemanticNode(node) || view.rule ? (managedPath(node.path) || '') : node.path;
      })
        .filter(function (p) { return p && !sourceMap.has(p); })));
      if (missingSourcePaths.length) {
        list.push({
          tone: 'info',
          text: missingSourcePaths.length + ' 个文件未随快照提供源码：' + missingSourcePaths.slice(0, 3).join('、') + '。'
        });
      }
      let invalidStepAnchors = 0;
      let unknownStepEdges = 0;
      orderedNodes.forEach(function (node) {
        const detail = detailsFor(node);
        if (!detail) return;
        detail.steps.forEach(function (step) { if (!step.anchorInfo.ok) invalidStepAnchors += 1; });
        detail.edges.forEach(function (edge) { if (!edge.fromKnown || !edge.toKnown) unknownStepEdges += 1; });
      });
      if (invalidStepAnchors) {
        list.push({ tone: 'warn', text: invalidStepAnchors + ' 个步骤锚点无效，仅展示文本。' });
      }
      if (unknownStepEdges) {
        list.push({ tone: 'warn', text: unknownStepEdges + ' 条步骤关系引用未知步骤，仍显式列出。' });
      }
      if (invalidRawNodeCount) {
        list.push({ tone: 'warn', text: invalidRawNodeCount + ' 条节点记录格式无效，已忽略。' });
      }
      if (invalidRawEdgeCount) {
        list.push({ tone: 'warn', text: invalidRawEdgeCount + ' 条边记录格式无效，已忽略。' });
      }
      return list;
    })();

    // ---------- DOM skeleton ----------
    const topbar = el('header', 'os-cc-topbar');
    const brand = el('div', 'os-cc-brand');
    brand.appendChild(el('span', 'os-cc-brand-title', '代码流程'));
    brand.appendChild(el('span', 'os-cc-static-badge', STATIC_STATUS_TEXT));
    topbar.appendChild(brand);

    const projectEl = el('div', 'os-cc-project', projectTitle);
    projectEl.title = projectTitle;
    topbar.appendChild(projectEl);

    const searchWrap = el('div', 'os-cc-search');
    searchWrap.setAttribute('role', 'search');
    const searchInput = el('input', 'os-cc-search-input');
    searchInput.type = 'search';
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;
    searchInput.placeholder = '搜索节点、函数或文件';
    searchInput.setAttribute('aria-label', '搜索代码流程节点');
    searchInput.setAttribute('aria-expanded', 'false');
    const searchResultsId = instanceId + '-search-results';
    searchInput.setAttribute('aria-controls', searchResultsId);
    const searchKbd = el('kbd', 'os-cc-search-kbd', '/');
    searchKbd.setAttribute('aria-hidden', 'true');
    const searchResultsEl = el('div', 'os-cc-search-results');
    searchResultsEl.id = searchResultsId;
    searchResultsEl.hidden = true;
    searchWrap.appendChild(searchInput);
    searchWrap.appendChild(searchKbd);
    searchWrap.appendChild(searchResultsEl);
    topbar.appendChild(searchWrap);

    const annotationToggle = makeButton('os-cc-anno-toggle', '',
      '中文解读：本地规则生成，非 AI；切换只改变展示，不运行任务、不外发源码');
    annotationToggle.setAttribute('data-action', 'toggle-annotation');
    annotationToggle.setAttribute('data-annotation-source', 'local-rule');
    annotationToggle.setAttribute('aria-pressed', 'true');
    const annoOptZh = el('span', 'os-cc-anno-opt', '中文解读');
    annoOptZh.setAttribute('data-annotation-option', 'zh');
    const annoOptOriginal = el('span', 'os-cc-anno-opt', '原方法名');
    annoOptOriginal.setAttribute('data-annotation-option', 'original');
    annotationToggle.appendChild(annoOptZh);
    annotationToggle.appendChild(annoOptOriginal);
    topbar.appendChild(annotationToggle);

    const inspectorToggle = makeButton('os-cc-inspector-toggle', '源码检查', '切换源码检查栏');
    inspectorToggle.setAttribute('data-action', 'toggle-inspector');
    topbar.appendChild(inspectorToggle);
    root.appendChild(topbar);

    const mainEl = el('div', 'os-cc-main');
    const stageEl = el('section', 'os-cc-stage');
    stageEl.setAttribute('aria-label', '代码流程画布');

    const svg = svgEl('svg', {
      class: 'os-cc-canvas',
      role: 'group',
      'aria-label': '代码流程静态关系图，可拖拽平移，滚轮缩放',
      preserveAspectRatio: 'xMidYMid meet'
    });
    stageEl.appendChild(svg);

    const stageInfo = el('div', 'os-cc-stage-info');
    const stageCountEl = el('span', 'os-cc-stage-count');
    const engineEl = el('span', 'os-cc-engine-tag');
    stageInfo.appendChild(stageCountEl);
    stageInfo.appendChild(engineEl);
    stageEl.appendChild(stageInfo);

    const focusBar = el('div', 'os-cc-focus-bar');
    focusBar.hidden = true;
    const focusTextEl = el('span', 'os-cc-focus-text');
    const focusResetBtn = makeButton('os-cc-inline-btn', '回到根邻居', '回到根节点的邻居聚焦');
    focusResetBtn.setAttribute('data-action', 'root-focus');
    const mainFocusBtn = makeButton('os-cc-inline-btn', '回到主链聚焦', '恢复主链阅读字号，保留图中全部节点与关系');
    mainFocusBtn.setAttribute('data-action', 'main-focus');
    mainFocusBtn.hidden = true;
    focusBar.appendChild(focusTextEl);
    focusBar.appendChild(focusResetBtn);
    focusBar.appendChild(mainFocusBtn);
    stageEl.appendChild(focusBar);

    const noticeWrap = el('div', 'os-cc-notice');
    noticeWrap.hidden = true;
    const noticeBtn = makeButton('os-cc-notice-btn', '数据提示', '显示数据提示');
    noticeBtn.setAttribute('data-action', 'notice-toggle');
    noticeBtn.setAttribute('aria-expanded', 'false');
    const noticePanel = el('div', 'os-cc-notice-panel');
    noticePanel.hidden = true;
    noticeWrap.appendChild(noticeBtn);
    noticeWrap.appendChild(noticePanel);
    stageEl.appendChild(noticeWrap);

    const toolsEl = el('div', 'os-cc-stage-tools');
    toolsEl.setAttribute('role', 'toolbar');
    toolsEl.setAttribute('aria-label', '画布缩放与定位');
    const zoomOutBtn = makeButton('os-cc-tool-btn', '−', '缩小画布');
    zoomOutBtn.setAttribute('data-action', 'zoom-out');
    const zoomInBtn = makeButton('os-cc-tool-btn', '＋', '放大画布');
    zoomInBtn.setAttribute('data-action', 'zoom-in');
    const fitBtn = makeButton('os-cc-tool-btn os-cc-tool-btn-wide', '适配画布', '适配全部可见节点');
    fitBtn.setAttribute('data-action', 'fit');
    const centerBtn = makeButton('os-cc-tool-btn os-cc-tool-btn-wide', '居中当前', '居中当前选中节点');
    centerBtn.setAttribute('data-action', 'center');
    toolsEl.appendChild(zoomOutBtn);
    toolsEl.appendChild(zoomInBtn);
    toolsEl.appendChild(fitBtn);
    toolsEl.appendChild(centerBtn);
    stageEl.appendChild(toolsEl);

    const legendEl = el('div', 'os-cc-legend');
    legendEl.setAttribute('aria-label', '关系图例');
    [
      { tone: 'schedule', text: '提交调度', tip: '通过 yield/await 提交给调度器（静态关系，不表示已运行）' },
      { tone: 'callback', text: '成功回调 / 分页', tip: '请求的异步成功回调；回到当前回调表示同一回调内的分页候选循环' },
      { tone: 'errback', text: '失败回调', tip: '请求的异步失败/错误回调，不混入普通成功路径' },
      { tone: 'source', text: '源码顺序（非运行）', tip: '同一源码作用域内的先后顺序，仅静态顺序，不是运行顺序' },
      { tone: 'call', text: '调用', tip: '普通 function/method 调用，静态指向被调用节点；灰色虚线归属边表示异步动作节点归属声明它的函数，完整语义保留在边 title 与详情中' },
      { tone: 'memory', text: '内存/产出', tip: '写入内存或产出数据，不表示已入库/已写磁盘' }
    ].forEach(function (item) {
      const row = el('span', 'os-cc-legend-item os-cc-legend-' + item.tone);
      row.setAttribute('title', item.tip);
      row.appendChild(el('span', 'os-cc-legend-swatch'));
      row.appendChild(el('span', 'os-cc-legend-label', item.text));
      legendEl.appendChild(row);
    });
    stageEl.appendChild(legendEl);

    const emptyEl = el('div', 'os-cc-empty');
    emptyEl.hidden = true;
    const emptyTitle = el('div', 'os-cc-empty-title', '暂无可展示的代码流程');
    const emptyHint = el('div', 'os-cc-empty-hint', '快照 graph.nodes 中没有节点。画面保持只读，不会发起网络请求或执行代码。');
    emptyEl.appendChild(emptyTitle);
    emptyEl.appendChild(emptyHint);
    stageEl.appendChild(emptyEl);

    const srLive = el('div', 'os-cc-sr');
    srLive.setAttribute('aria-live', 'polite');
    stageEl.appendChild(srLive);

    const inspector = el('aside', 'os-cc-inspector');
    inspector.setAttribute('aria-label', '源码检查');
    mainEl.appendChild(stageEl);
    mainEl.appendChild(inspector);
    root.appendChild(mainEl);

    host.appendChild(root);

    const mq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 860px), (max-height: 560px)')
      : null;
    const reducedMotionMq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    let stageResizeObserver = null;
    let cameraMotion = null;
    let locateHint = null;
    let cameraMotionSeq = 0;
    const state = {
      selectedKey: defaultNode ? defaultNode.key : null,
      currentFile: defaultNode && defaultNode.path ? defaultNode.path : (filePaths[0] || ''),
      inspectorOpen: !(mq && mq.matches),
      inspectorMode: 'source',
      sourceScrollTop: 0,
      openCandidateLine: null,
      searchOpen: false,
      searchActive: 0,
      searchResultKeys: [],
      noticeOpen: false,
      focusRootKey: defaultFocusRoot ? defaultFocusRoot.key : null,
      visibleKeys: new Set(),
      focusTruncated: false,
      annotationMode: 'zh',
      fitView: { x: 0, y: 0, w: 1200, h: 640 },
      view: null,
      viewMode: null,
      readableFocusActive: false,
      mainFocusView: null,
      mainFocusReduced: false,
      viewportClipRect: null,
      lastStageKey: '',
      edgeGeoms: new Map(),
      labelSuppressed: new Set(),
      pan: null,
      compact: !!(mq && mq.matches),
      destroyed: false
    };

    function annotationDisplayActive() {
      return annotationsEnabled && state.annotationMode !== 'original';
    }

    function syncAnnotationToggle() {
      const active = annotationDisplayActive();
      annotationToggle.setAttribute('aria-pressed', active ? 'true' : 'false');
      annotationToggle.setAttribute('aria-disabled', annotationsEnabled ? 'false' : 'true');
      annotationToggle.disabled = !annotationsEnabled;
      annotationToggle.classList.toggle('os-cc-anno-toggle-disabled', !annotationsEnabled);
      annoOptZh.classList.toggle('os-cc-anno-opt-on', active);
      annoOptOriginal.classList.toggle('os-cc-anno-opt-on', !active);
      const stateDesc = active ? '当前：中文解读' : '当前：原方法名';
      const hint = annotationsEnabled
        ? '本地规则生成，非 AI；切换只改变展示，不运行任务、不外发源码'
        : '版本不一致或版本未标注，已停用中文解读';
      const labelText = stateDesc + (annotationsEnabled ? '，可切换中文解读/原方法名' : '') + '。' + hint;
      annotationToggle.setAttribute('aria-label', labelText);
      annotationToggle.title = labelText;
      root.setAttribute('data-os-cc-annotation-mode', active ? 'zh' : 'original');
      root.setAttribute('data-os-cc-annotation-enabled', annotationsEnabled ? 'true' : 'false');
      root.setAttribute('data-os-cc-annotation-rule', ANNOTATION_RULE_VERSION);
      root.classList.toggle('os-cc-anno-zh', active);
      root.classList.toggle('os-cc-anno-disabled', !annotationsEnabled);
    }
    syncAnnotationToggle();

    // RD17: compact single-current-file source interval index (mount-local metadata only).
    let candidateIndexMemo = null;

    function emptyCandidateIndex() {
      return {
        linkedCount: 0,
        countAt: function () { return 0; },
        get: function () { return undefined; }
      };
    }

    function buildCandidateIndexForFile(path) {
      if (versionMismatch) return emptyCandidateIndex();
      const lines = getLines(path);
      if (!lines || !lines.length) return emptyCandidateIndex();
      let counts;
      try {
        counts = new Int32Array(lines.length + 2);
      } catch (capacityError) {
        return emptyCandidateIndex();
      }
      const eligible = [];
      orderedNodes.forEach(function (node) {
        if (!node.anchorInfo.ok || node.anchorInfo.path !== path) return;
        const a = node.anchorInfo;
        if (!Number.isInteger(a.startLine) || !Number.isInteger(a.endLine)) return;
        const start = Math.max(1, a.startLine);
        const end = Math.min(lines.length, a.endLine);
        if (start > end) return;
        eligible.push(node);
        counts[start] += 1;
        counts[end + 1] -= 1;
      });
      eligible.sort(function (a, b) {
        const spanA = a.anchorInfo.endLine - a.anchorInfo.startLine;
        const spanB = b.anchorInfo.endLine - b.anchorInfo.startLine;
        if (spanA !== spanB) return spanA - spanB;
        if (a.anchorInfo.startLine !== b.anchorInfo.startLine) return b.anchorInfo.startLine - a.anchorInfo.startLine;
        return a.idx - b.idx;
      });
      let running = 0;
      let linkedCount = 0;
      for (let lineNo = 1; lineNo <= lines.length; lineNo += 1) {
        running += counts[lineNo];
        counts[lineNo] = running;
        if (running > 0) linkedCount += 1;
      }
      const lineCount = lines.length;
      return {
        linkedCount: linkedCount,
        countAt: function (lineNo) {
          if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lineCount) return 0;
          return counts[lineNo];
        },
        get: function (lineNo) {
          if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lineCount) return undefined;
          if (counts[lineNo] <= 0) return undefined;
          const list = [];
          for (let i = 0; i < eligible.length; i += 1) {
            const node = eligible[i];
            if (node.anchorInfo.startLine <= lineNo && node.anchorInfo.endLine >= lineNo) list.push(node);
          }
          return list;
        }
      };
    }

    function candidateIndexForFile(path) {
      if (candidateIndexMemo && candidateIndexMemo.path === path) return candidateIndexMemo.index;
      const index = buildCandidateIndexForFile(path);
      candidateIndexMemo = { path: path, index: index };
      return index;
    }

    function currentLineCandidates() {
      return candidateIndexForFile(state.currentFile);
    }

    function focusPriority(node) {
      const order = { entry: 0, request: 1, function: 2, unknown: 3, memory: 4, yield: 4, persist: 4, action: 4, other: 5 };
      return (order[node.category] !== undefined ? order[node.category] : 9) * 100000 + node.idx;
    }

    function computeVisibleKeys() {
      if (!orderedNodes.length) {
        state.visibleKeys = new Set();
        state.focusTruncated = false;
        return;
      }
      if (!focusMode) {
        state.visibleKeys = new Set(orderedNodes.map(function (node) { return node.key; }));
        state.focusTruncated = false;
        return;
      }
      let rootNode = byKey.get(state.focusRootKey) || defaultFocusRoot || orderedNodes[0];
      state.focusRootKey = rootNode.key;
      let keys = cyNeighborhoodKeys(rootNode).filter(function (key) { return byKey.has(key); });
      if (keys.indexOf(rootNode.key) === -1) keys.unshift(rootNode.key);
      if (state.selectedKey && keys.indexOf(state.selectedKey) === -1) keys.push(state.selectedKey);
      let unique = [];
      const seen = new Set();
      keys.forEach(function (key) {
        if (!seen.has(key) && byKey.has(key)) { seen.add(key); unique.push(byKey.get(key)); }
      });
      state.focusTruncated = unique.length > MAX_FOCUS_NODES;
      if (state.focusTruncated) {
        const keep = new Set([rootNode.key]);
        if (state.selectedKey && seen.has(state.selectedKey)) keep.add(state.selectedKey);
        const rootItems = unique.filter(function (node) { return keep.has(node.key); });
        const rest = unique.filter(function (node) { return !keep.has(node.key); })
          .sort(function (a, b) { return focusPriority(a) - focusPriority(b); });
        unique = rootItems.concat(rest).slice(0, MAX_FOCUS_NODES);
      }
      state.visibleKeys = new Set(unique.map(function (node) { return node.key; }));
    }

    function visibleNodeList() {
      return orderedNodes.filter(function (node) { return state.visibleKeys.has(node.key); });
    }

    function visibleEdgeList() {
      return edges.filter(function (edge) {
        return state.visibleKeys.has(edge.from.key) && state.visibleKeys.has(edge.to.key);
      });
    }

    function fitForVisible(includeOverlayBar) {
      const visible = visibleNodeList();
      if (!visible.length) return { x: 0, y: 0, w: LAYOUT.minFitW, h: LAYOUT.minFitH };
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      visible.forEach(function (node) {
        minX = Math.min(minX, node.box.left);
        maxX = Math.max(maxX, node.box.right);
        minY = Math.min(minY, node.box.top);
        maxY = Math.max(maxY, node.box.bottom);
      });
      state.edgeGeoms.forEach(function (geom) {
        if (!geom || !geom.points) return;
        geom.points.forEach(function (point) {
          minX = Math.min(minX, point.x);
          maxX = Math.max(maxX, point.x);
          minY = Math.min(minY, point.y);
          maxY = Math.max(maxY, point.y);
        });
        if (geom.label && geom.label.visible) {
          minX = Math.min(minX, geom.label.x - geom.label.w / 2);
          maxX = Math.max(maxX, geom.label.x + geom.label.w / 2);
          minY = Math.min(minY, geom.label.y - geom.label.h / 2);
          maxY = Math.max(maxY, geom.label.y + geom.label.h / 2);
        }
      });
      const topPad = (includeOverlayBar || focusMode) ? LAYOUT.fitTopPadWithBar : LAYOUT.fitTopPad;
      let fit = {
        x: minX - LAYOUT.sidePad,
        y: minY - topPad,
        w: (maxX - minX) + LAYOUT.sidePad * 2,
        h: (maxY - minY) + topPad + LAYOUT.fitBottomPad
      };
      if (fit.w < LAYOUT.minFitW) {
        fit.x -= (LAYOUT.minFitW - fit.w) / 2;
        fit.w = LAYOUT.minFitW;
      }
      if (fit.h < LAYOUT.minFitH) {
        fit.y -= (LAYOUT.minFitH - fit.h) / 2;
        fit.h = LAYOUT.minFitH;
      }
      return fit;
    }

    function stageSize() {
      const rect = typeof stageEl.getBoundingClientRect === 'function' ? stageEl.getBoundingClientRect() : null;
      const w = stageEl.clientWidth || (rect && rect.width) || 0;
      const h = stageEl.clientHeight || (rect && rect.height) || 0;
      return { w: w > 0 ? w : 728, h: h > 0 ? h : 727 };
    }

    function viewScaleFor(view) {
      if (!view || !view.w || !view.h) return 1;
      const stage = stageSize();
      return Math.min(stage.w / view.w, stage.h / view.h);
    }

    function computeFocusView(focusInfo, skipBackEdges) {
      if (!focusInfo || !focusInfo.keys || !focusInfo.keys.size) return null;
      const focusKeys = focusInfo.keys;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      orderedNodes.forEach(function (node) {
        if (!focusKeys.has(node.key)) return;
        minX = Math.min(minX, node.box.left);
        maxX = Math.max(maxX, node.box.right);
        minY = Math.min(minY, node.box.top);
        maxY = Math.max(maxY, node.box.bottom);
      });
      state.edgeGeoms.forEach(function (geom, key) {
        const edge = edgeByKey.get(key);
        if (!edge) return;
        if (!focusKeys.has(edge.from.key) || !focusKeys.has(edge.to.key)) return;
        if (skipBackEdges) {
          const fromLayer = layoutInfo.layerOf.get(edge.from.key);
          const toLayer = layoutInfo.layerOf.get(edge.to.key);
          if (toLayer <= fromLayer) return;
        }
        geom.points.forEach(function (point) {
          minX = Math.min(minX, point.x);
          maxX = Math.max(maxX, point.x);
          minY = Math.min(minY, point.y);
          maxY = Math.max(maxY, point.y);
        });
        if (geom.label && geom.label.visible) {
          minX = Math.min(minX, geom.label.x - geom.label.w / 2);
          maxX = Math.max(maxX, geom.label.x + geom.label.w / 2);
          minY = Math.min(minY, geom.label.y - geom.label.h / 2);
          maxY = Math.max(maxY, geom.label.y + geom.label.h / 2);
        }
      });
      if (!Number.isFinite(minX)) return null;
      return {
        x: minX - LAYOUT.sidePad,
        y: minY - LAYOUT.focusTopPad,
        w: (maxX - minX) + LAYOUT.sidePad * 2,
        h: (maxY - minY) + LAYOUT.focusTopPad + LAYOUT.focusBottomPad
      };
    }

    function computeSuppressedLabelKeys() {
      const suppressed = new Set();
      // Keep the first visible explanation per repeated ownership/source_order group; duplicates keep title & DOM.
      const dedupeSeen = new Set();
      state.edgeGeoms.forEach(function (geom, key) {
        if (!geom.label || !geom.label.visible) return;
        const edge = edgeByKey.get(key);
        if (!edge) return;
        const group = isOwnershipEdge(edge) ? 'ownership' : (edge.kind === 'source_order' ? 'source_order' : '');
        if (!group) return;
        if (dedupeSeen.has(group)) suppressed.add(key);
        else dedupeSeen.add(group);
      });
      if (!state.readableFocusActive || state.viewMode !== 'focus' || !state.view) return suppressed;
      const stage = stageSize();
      const scale = viewScaleFor(state.view);
      if (!scale) return suppressed;
      const offsetX = (stage.w - state.view.w * scale) / 2;
      const offsetY = (stage.h - state.view.h * scale) / 2;
      const topReserve = 96;
      const bottomReserve = 60;
      state.edgeGeoms.forEach(function (geom, key) {
        if (!geom.label || !geom.label.visible) return;
        const left = offsetX + (geom.label.x - geom.label.w / 2 - state.view.x) * scale;
        const right = offsetX + (geom.label.x + geom.label.w / 2 - state.view.x) * scale;
        const top = offsetY + (geom.label.y - geom.label.h / 2 - state.view.y) * scale;
        const bottom = offsetY + (geom.label.y + geom.label.h / 2 - state.view.y) * scale;
        const hitsTop = top < topReserve && right > 0 && left < 650;
        const hitsBottom = bottom > stage.h - bottomReserve;
        const outsideX = geom.label.x < state.view.x || geom.label.x > state.view.x + state.view.w;
        if (hitsTop || hitsBottom || (state.mainFocusReduced && outsideX)) suppressed.add(key);
      });
      return suppressed;
    }

    function readableFocusCandidate(keys, maxBottom, skipBackEdges) {
      if (!keys || !keys.size || keys.size >= orderedNodes.length) return null;
      let view = computeFocusView({ keys: keys }, skipBackEdges);
      if (!view) return null;
      // Do not let the next layer peek into the padding below a shorter prefix focus.
      if (maxBottom && view.y + view.h > maxBottom) {
        view = { x: view.x, y: view.y, w: view.w, h: maxBottom - view.y };
      }
      return { view: view, scale: viewScaleFor(view) };
    }

    function evaluateReadableFocus() {
      state.readableFocusActive = false;
      state.mainFocusView = null;
      state.mainFocusReduced = false;
      state.viewMode = null;
      if (focusMode) return;
      if (orderedNodes.length < 12) return;
      if (state.visibleKeys.size !== orderedNodes.length) return;
      if (!layoutInfo.layers || layoutInfo.layers.length < 2) return;
      // Preserve existing single-column long-chain fit behavior (48/120); medium vertical chains may focus.
      const singleColumn = layoutInfo.layers.every(function (layer) { return layer.length <= 1; });
      if (singleColumn && orderedNodes.length > 24) return;
      const minTitleFont = 15;
      const targetTitlePx = 11;
      const fullScale = viewScaleFor(state.fitView);
      if (minTitleFont * fullScale >= targetTitlePx) return;
      const minFocusScale = targetTitlePx / minTitleFont;
      function usable(candidate) {
        return !!candidate && candidate.scale >= minFocusScale && candidate.scale > fullScale * 1.12;
      }
      let chosen = readableFocusCandidate(layoutInfo.focusInfo && layoutInfo.focusInfo.keys);
      let chosenReduced = false;
      if (!usable(chosen)) {
        chosen = null;
        const prefix = new Set();
        layoutInfo.layers.forEach(function (layer, li) {
          layer.forEach(function (node) { prefix.add(node.key); });
          if (!layer.length) return;
          let nextTop = Infinity;
          for (let ni = li + 1; ni < layoutInfo.layers.length; ni += 1) {
            if (!layoutInfo.layers[ni].length) continue;
            nextTop = Math.min.apply(null, layoutInfo.layers[ni].map(function (node) { return node.box.top; }));
            break;
          }
          let candidate = readableFocusCandidate(new Set(prefix), nextTop);
          let reduced = false;
          if (!usable(candidate)) {
            candidate = readableFocusCandidate(new Set(prefix), nextTop, true);
            reduced = usable(candidate);
          }
          if (usable(candidate)) { chosen = candidate; chosenReduced = reduced; }
        });
      }
      if (!chosen) return;
      state.mainFocusView = chosen.view;
      state.mainFocusReduced = chosenReduced;
      state.readableFocusActive = true;
      state.viewMode = 'focus';
    }

    function applyViewBox() {
      const v = state.view || state.fitView;
      svg.setAttribute('viewBox', v.x + ' ' + v.y + ' ' + v.w + ' ' + v.h);
      if (state.viewportClipRect) {
        state.viewportClipRect.setAttribute('x', v.x);
        state.viewportClipRect.setAttribute('y', v.y);
        state.viewportClipRect.setAttribute('width', v.w);
        state.viewportClipRect.setAttribute('height', v.h);
      }
    }

    function setView(next) {
      const fit = state.fitView;
      const minW = fit.w / 8;
      const maxW = fit.w * 3;
      let w = clamp(next.w, minW, maxW);
      const ratio = w / next.w;
      let h = next.h * ratio;
      if (next.h * ratio < fit.h / 8) {
        const minRatio = (fit.h / 8) / next.h;
        w = clamp(next.w * minRatio, minW, maxW);
        const r2 = w / next.w;
        h = next.h * r2;
      }
      if (h > fit.h * 3) {
        const maxRatio = (fit.h * 3) / next.h;
        if (next.w * maxRatio >= minW) {
          w = next.w * maxRatio;
          h = next.h * maxRatio;
        }
      }
      state.view = { x: next.x, y: next.y, w: w, h: h };
      applyViewBox();
    }

    function markFreeView() {
      if (state.readableFocusActive && state.viewMode && state.viewMode !== 'free') {
        state.viewMode = 'free';
        if (state.labelSuppressed && state.labelSuppressed.size) renderCanvas(false);
        else renderChrome();
      }
    }

    function prefersReducedMotion() {
      return !!(reducedMotionMq && reducedMotionMq.matches);
    }

    function stopCameraRaf(motion) {
      if (motion && motion.rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        try { window.cancelAnimationFrame(motion.rafId); } catch (ignore) { /* noop */ }
      }
      if (motion) motion.rafId = null;
    }

    function cancelCameraMotion() {
      if (!cameraMotion) return;
      const motion = cameraMotion;
      cameraMotion = null;
      stopCameraRaf(motion);
    }

    function clearLocateHint() {
      if (!locateHint) return;
      const hint = locateHint;
      locateHint = null;
      if (hint.timer !== null) clearTimeout(hint.timer);
      if (hint.el) {
        hint.el.classList.remove('os-cc-node-locate-hint');
        if (hint.onAnimationEnd) hint.el.removeEventListener('animationend', hint.onAnimationEnd);
      }
    }

    function cancelLocateMotion() {
      cancelCameraMotion();
      clearLocateHint();
    }

    function nodeElementFor(key) {
      const nodeEls = svg.querySelectorAll('.os-cc-node');
      for (let i = 0; i < nodeEls.length; i += 1) {
        if (nodeEls[i].getAttribute('data-node-key') === key) return nodeEls[i];
      }
      return null;
    }

    function showLocateHint(key) {
      clearLocateHint();
      if (state.destroyed || prefersReducedMotion()) return;
      const nodeEl = nodeElementFor(key);
      if (!nodeEl) return;
      const hint = { el: nodeEl, timer: null, onAnimationEnd: null };
      hint.onAnimationEnd = function (ev) {
        if (locateHint !== hint) return;
        if (ev && ev.animationName === 'os-cc-node-locate-outline' &&
          ev.target && ev.target.classList && ev.target.classList.contains('os-cc-node-box')) {
          clearLocateHint();
        }
      };
      nodeEl.addEventListener('animationend', hint.onAnimationEnd);
      nodeEl.classList.add('os-cc-node-locate-hint');
      hint.timer = setTimeout(function () {
        if (locateHint === hint) clearLocateHint();
      }, LOCATE_HINT_FALLBACK_MS);
      locateHint = hint;
    }

    function easeOutProgress(progress) {
      const remaining = 1 - progress;
      return 1 - remaining * remaining * remaining;
    }

    function computeCenterTarget(box) {
      if (!state.view || !box) return null;
      let v = state.view;
      let mode = state.viewMode;
      if (state.readableFocusActive) {
        const scale = viewScaleFor(v);
        if (scale < 0.8) {
          const stage = stageSize();
          const fit = state.fitView || v;
          const aspect = v.h / v.w;
          const maxW = Math.min(fit.w, stage.w / 0.8);
          const maxH = Math.min(fit.h, stage.h / 0.8);
          let targetW = maxW;
          let targetH = targetW * aspect;
          if (targetH > maxH) {
            targetH = maxH;
            targetW = targetH / aspect;
          }
          targetW = Math.min(fit.w, targetW);
          targetH = Math.min(fit.h, targetH);
          v = { x: box.cx - targetW / 2, y: box.cy - targetH / 2, w: targetW, h: targetH };
          mode = 'free';
        } else {
          v = { x: box.cx - v.w / 2, y: box.cy - v.h / 2, w: v.w, h: v.h };
        }
      } else {
        v = { x: box.cx - v.w / 2, y: box.cy - v.h / 2, w: v.w, h: v.h };
      }
      return { view: { x: v.x, y: v.y, w: v.w, h: v.h }, mode: mode };
    }

    function finishCenterTarget(target) {
      if (!target || !target.view) return;
      state.view = { x: target.view.x, y: target.view.y, w: target.view.w, h: target.view.h };
      if (state.readableFocusActive) state.viewMode = target.mode;
      applyViewBox();
      if (state.readableFocusActive) {
        if (state.labelSuppressed && state.labelSuppressed.size) renderCanvas(false);
        else renderChrome();
      }
    }

    function centerOnBox(box) {
      cancelLocateMotion();
      const target = computeCenterTarget(box);
      if (!target) return;
      finishCenterTarget(target);
    }

    function locateWithMotion(key, box) {
      cancelLocateMotion();
      const target = computeCenterTarget(box);
      if (!target) return;
      const from = { x: state.view.x, y: state.view.y, w: state.view.w, h: state.view.h };
      const targetView = target.view;
      const zeroDistance = Math.abs(from.x - targetView.x) < 0.01 &&
        Math.abs(from.y - targetView.y) < 0.01 &&
        Math.abs(from.w - targetView.w) < 0.01 &&
        Math.abs(from.h - targetView.h) < 0.01;
      const hidden = document.hidden === true || document.visibilityState === 'hidden';
      const rafReady = typeof window.requestAnimationFrame === 'function' &&
        typeof window.cancelAnimationFrame === 'function';
      if (zeroDistance || hidden || !rafReady || prefersReducedMotion()) {
        finishCenterTarget(target);
        showLocateHint(key);
        return;
      }
      const motion = {
        id: ++cameraMotionSeq,
        rafId: null,
        key: key,
        from: from,
        target: target,
        startTime: null
      };
      cameraMotion = motion;
      function step(now) {
        if (state.destroyed || cameraMotion !== motion) return;
        if (prefersReducedMotion()) {
          cameraMotion = null;
          motion.rafId = null;
          finishCenterTarget(motion.target);
          return;
        }
        const stamp = typeof now === 'number' && Number.isFinite(now) ? now : performance.now();
        if (motion.startTime === null) motion.startTime = stamp;
        const elapsed = Math.max(0, stamp - motion.startTime);
        const progress = Math.min(1, elapsed / LOCATE_VIEW_MS);
        if (progress >= 1) {
          cameraMotion = null;
          motion.rafId = null;
          finishCenterTarget(motion.target);
          if (state.selectedKey === motion.key) showLocateHint(motion.key);
          return;
        }
        const eased = easeOutProgress(progress);
        state.view = {
          x: motion.from.x + (motion.target.view.x - motion.from.x) * eased,
          y: motion.from.y + (motion.target.view.y - motion.from.y) * eased,
          w: motion.from.w + (motion.target.view.w - motion.from.w) * eased,
          h: motion.from.h + (motion.target.view.h - motion.from.h) * eased
        };
        applyViewBox();
        motion.rafId = window.requestAnimationFrame(step);
      }
      motion.rafId = window.requestAnimationFrame(step);
    }

    function zoomAt(factor, anchorPoint) {
      if (!state.view || !orderedNodes.length) return;
      cancelLocateMotion();
      const v = state.view;
      const anchor = anchorPoint || { x: v.x + v.w / 2, y: v.y + v.h / 2 };
      const targetW = v.w * factor;
      const fit = state.fitView;
      const newW = clamp(targetW, fit.w / 8, fit.w * 3);
      const ratio = newW / v.w;
      setView({
        x: anchor.x - (anchor.x - v.x) * ratio,
        y: anchor.y - (anchor.y - v.y) * ratio,
        w: newW,
        h: v.h * ratio
      });
      markFreeView();
    }

    function fitCanvas() {
      cancelLocateMotion();
      state.fitView = fitForVisible(state.readableFocusActive || focusMode);
      state.view = { x: state.fitView.x, y: state.fitView.y, w: state.fitView.w, h: state.fitView.h };
      if (state.readableFocusActive) {
        state.viewMode = 'overview';
        renderCanvas(false);
        return;
      }
      applyViewBox();
      renderChrome();
    }

    function focusMainChain() {
      if (!state.readableFocusActive || !state.mainFocusView) return;
      cancelLocateMotion();
      const v = state.mainFocusView;
      state.view = { x: v.x, y: v.y, w: v.w, h: v.h };
      state.viewMode = 'focus';
      renderCanvas(false);
    }

    function syncReadableFocusToStage() {
      if (!state.readableFocusActive || state.viewMode !== 'focus') return;
      cancelLocateMotion();
      state.fitView = fitForVisible(false);
      evaluateReadableFocus();
      if (state.readableFocusActive) {
        state.fitView = fitForVisible(true);
        const v = state.mainFocusView;
        state.view = { x: v.x, y: v.y, w: v.w, h: v.h };
      } else {
        state.fitView = fitForVisible(false);
        state.view = { x: state.fitView.x, y: state.fitView.y, w: state.fitView.w, h: state.fitView.h };
      }
      renderCanvas(false);
    }

    // ---------- Canvas rendering ----------
    function round1(value) {
      return Math.round(value * 10) / 10;
    }

    function simplifyPoints(points) {
      const out = [];
      points.forEach(function (point) {
        const p = { x: round1(point.x), y: round1(point.y) };
        if (out.length && Math.abs(out[out.length - 1].x - p.x) < 0.01 && Math.abs(out[out.length - 1].y - p.y) < 0.01) return;
        if (out.length >= 2) {
          const a = out[out.length - 2];
          const b = out[out.length - 1];
          const sameX = Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - p.x) < 0.01;
          const sameY = Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - p.y) < 0.01;
          if (sameX || sameY) {
            out[out.length - 1] = p;
            return;
          }
        }
        out.push(p);
      });
      return out;
    }

    function rectHitsRect(a, b, margin) {
      return a.left < b.right + margin && a.right > b.left - margin &&
        a.top < b.bottom + margin && a.bottom > b.top - margin;
    }

    function segmentHitsRect(p, q, rect) {
      if (Math.abs(p.y - q.y) < 0.5) {
        const minX = Math.min(p.x, q.x);
        const maxX = Math.max(p.x, q.x);
        return p.y > rect.top && p.y < rect.bottom && maxX > rect.left + 1 && minX < rect.right - 1;
      }
      if (Math.abs(p.x - q.x) < 0.5) {
        const minY = Math.min(p.y, q.y);
        const maxY = Math.max(p.y, q.y);
        return p.x > rect.left && p.x < rect.right && maxY > rect.top + 1 && minY < rect.bottom - 1;
      }
      return false;
    }

    function labelPriority(edge) {
      if (isOwnershipEdge(edge)) return 60;
      if (edge.kind === 'callback') {
        const bind = str(edge.raw.binding, '');
        const unknown = bind === 'unbound' || edge.to.kind === 'unknown' || edge.raw.certainty === 'unknown';
        if (unknown) return 30;
        return 10;
      }
      if (edge.kind === 'schedule' || edge.kind === 'source_order') return 10;
      if (edge.kind === 'errback') return 15;
      if (edge.kind === 'memory_write' || edge.kind === 'yield_item') return 25;
      if (edge.kind === 'call') return 35;
      return 40;
    }

    function polylineMidpoint(points) {
      let total = 0;
      const lens = [];
      for (let i = 0; i < points.length - 1; i += 1) {
        const len = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
        lens.push(len);
        total += len;
      }
      let target = total / 2;
      for (let i = 0; i < lens.length; i += 1) {
        if (target <= lens[i]) {
          const t = lens[i] > 0 ? target / lens[i] : 0;
          return {
            x: points[i].x + (points[i + 1].x - points[i].x) * t,
            y: points[i].y + (points[i + 1].y - points[i].y) * t
          };
        }
        target -= lens[i];
      }
      return { x: points[0].x, y: points[0].y };
    }

    function labelCandidatesFor(edge, geometry, metric, plan) {
      const pts = geometry.points;
      const halfW = metric.bgW / 2;
      const halfH = metric.bgH / 2;
      const candidates = [];
      const seen = new Set();
      function add(cx, cy) {
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
        const rx = round1(cx), ry = round1(cy);
        const key = rx + ',' + ry;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({
          cx: rx,
          cy: ry,
          rect: { left: rx - halfW, right: rx + halfW, top: ry - halfH, bottom: ry + halfH }
        });
      }
      if (plan && plan.type === 'helperSide' && plan.sameRowDirect) {
        const yBottom = Math.max(edge.from.box.bottom, edge.to.box.bottom);
        const yTop = Math.min(edge.from.box.top, edge.to.box.top);
        const midX = (edge.from.box.cx + edge.to.box.cx) / 2;
        add(midX, yBottom + halfH + 9);
        add(midX, yTop - halfH - 9);
      }
      if (pts.length < 2) return candidates;
      const segs = [];
      for (let i = 0; i < pts.length - 1; i += 1) {
        const p = pts[i], q = pts[i + 1];
        const dx = q.x - p.x, dy = q.y - p.y;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;
        segs.push({ p: p, q: q, len: len, horizontal: Math.abs(dy) < 0.5, vertical: Math.abs(dx) < 0.5 });
      }
      const hsegs = segs.filter(function (s) { return s.horizontal; })
        .sort(function (a, b) { return b.len - a.len; });
      const vsegs = segs.filter(function (s) { return s.vertical; })
        .sort(function (a, b) { return b.len - a.len; });
      const prefOutside = !!(plan && (plan.type === 'ownership' || plan.type === 'feedback' ||
        plan.type === 'errback' || plan.type === 'skip' || plan.type === 'backcall' ||
        (plan.type === 'helperSide' && !plan.sameRowDirect)));
      function addHorizontal() {
        hsegs.forEach(function (seg) {
          const fractions = seg.len >= 70 ? [0.5, 0.32, 0.68, 0.2, 0.8] : [0.5, 0.3, 0.7];
          fractions.forEach(function (t) {
            add(seg.p.x + (seg.q.x - seg.p.x) * t, seg.p.y);
          });
        });
      }
      function addVertical() {
        vsegs.forEach(function (seg) {
          const fractions = seg.len >= 80 ? [0.5, 0.35, 0.65, 0.22, 0.78, 0.12, 0.88] : [0.5, 0.3, 0.7];
          const sideOrder = prefOutside
            ? (plan.side === 'right' ? [1, -1, 0] : [-1, 1, 0])
            : [1, -1, 0];
          fractions.forEach(function (t) {
            const cy = seg.p.y + (seg.q.y - seg.p.y) * t;
            sideOrder.forEach(function (side) {
              if (side === 0) add(seg.p.x, cy);
              else add(seg.p.x + side * (halfW + 9), cy);
            });
          });
        });
      }
      if (prefOutside) { addVertical(); addHorizontal(); }
      else { addHorizontal(); addVertical(); }
      const mid = polylineMidpoint(pts);
      add(mid.x, mid.y);
      return candidates;
    }

    function placeEdgeLabels(visibleEdges, geoms, visibleNodes) {
      const obstacles = visibleNodes.map(function (node) { return node.box; });
      const ordered = visibleEdges.slice().sort(function (a, b) {
        const pa = labelPriority(a), pb = labelPriority(b);
        return pa - pb || a.idx - b.idx;
      });
      const placed = [];
      // Per-call line-hit segment index: geometry points are fixed during one placeEdgeLabels call.
      // Horizontal precedence |dy| < 0.5, else vertical only when |dx| < 0.5, else diagonal (zero hits).
      // Every segment occurrence is kept; same edge key is excluded per query. Unexpected geometry
      // shape or non-finite points/rect bounds fall back to the original segmentHitsRect full scanner.
      function buildLineHitIndex() {
        const horizontal = [];
        const vertical = [];
        let valid = true;
        geoms.forEach(function (other, key) {
          if (!valid) return;
          if (other === null || (typeof other !== 'object' && typeof other !== 'function')) { valid = false; return; }
          const desc = Object.getOwnPropertyDescriptor(other, 'points');
          if (!desc || !('value' in desc) || !Array.isArray(desc.value)) { valid = false; return; }
          const otherPts = desc.value;
          for (let s = 0; s < otherPts.length - 1; s += 1) {
            const p = otherPts[s], q = otherPts[s + 1];
            if (!p || !q || !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
                !Number.isFinite(q.x) || !Number.isFinite(q.y)) {
              valid = false;
              return;
            }
            if (Math.abs(p.y - q.y) < 0.5) {
              horizontal.push({ key: key, coord: p.y, lo: Math.min(p.x, q.x), hi: Math.max(p.x, q.x) });
            } else if (Math.abs(p.x - q.x) < 0.5) {
              vertical.push({ key: key, coord: p.x, lo: Math.min(p.y, q.y), hi: Math.max(p.y, q.y) });
            }
          }
        });
        if (!valid) return null;
        horizontal.sort(function (a, b) { return a.coord - b.coord; });
        vertical.sort(function (a, b) { return a.coord - b.coord; });
        return { horizontal: horizontal, vertical: vertical };
      }
      function fullLineHits(edgeKey, rect) {
        let lineHits = 0;
        geoms.forEach(function (other, key) {
          if (key === edgeKey) return;
          const otherPts = other.points;
          for (let s = 0; s < otherPts.length - 1; s += 1) {
            if (segmentHitsRect(otherPts[s], otherPts[s + 1], rect)) lineHits += 1;
          }
        });
        return lineHits;
      }
      function querySegments(list, coordLow, coordHigh, spanLeft, spanRight, edgeKey) {
        let loIdx = 0, hiIdx = list.length;
        while (loIdx < hiIdx) {
          const mid = (loIdx + hiIdx) >>> 1;
          if (list[mid].coord > coordLow) hiIdx = mid;
          else loIdx = mid + 1;
        }
        let count = 0;
        for (let i = loIdx; i < list.length; i += 1) {
          const seg = list[i];
          if (!(seg.coord < coordHigh)) break;
          if (seg.key !== edgeKey && seg.hi > spanLeft && seg.lo < spanRight) count += 1;
        }
        return count;
      }
      let lineIndex = null;
      function countLineHits(edgeKey, rect) {
        if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom) ||
            !Number.isFinite(rect.left) || !Number.isFinite(rect.right)) {
          return fullLineHits(edgeKey, rect);
        }
        if (lineIndex === null) {
          try {
            lineIndex = buildLineHitIndex() || false;
          } catch (prepError) {
            lineIndex = false;
          }
        }
        if (lineIndex === false) return fullLineHits(edgeKey, rect);
        return querySegments(lineIndex.horizontal, rect.top, rect.bottom, rect.left + 1, rect.right - 1, edgeKey) +
          querySegments(lineIndex.vertical, rect.left, rect.right, rect.top + 1, rect.bottom - 1, edgeKey);
      }
      ordered.forEach(function (edge) {
        const geom = geoms.get(edge.key);
        if (!geom) return;
        const metric = edgeScreenLabel(edge);
        const plan = layoutInfo.plans.get(edge.key) || {};
        const candidates = labelCandidatesFor(edge, geom, metric, plan);
        let chosen = null;
        let fallback = null;
        for (let i = 0; i < candidates.length; i += 1) {
          const cand = candidates[i];
          let blocked = false;
          for (let n = 0; n < obstacles.length; n += 1) {
            if (rectHitsRect(cand.rect, obstacles[n], 4)) { blocked = true; break; }
          }
          if (blocked) continue;
          for (let p = 0; p < placed.length; p += 1) {
            if (rectHitsRect(cand.rect, placed[p].rect, 6)) { blocked = true; break; }
          }
          if (blocked) continue;
          const lineHits = countLineHits(edge.key, cand.rect);
          if (lineHits === 0) { chosen = cand; break; }
          if (!fallback || lineHits < fallback.lineHits) fallback = { cand: cand, lineHits: lineHits };
        }
        const pick = chosen || (fallback && fallback.cand);
        if (pick) {
          geom.label = {
            visible: true, x: pick.cx, y: pick.cy, w: metric.bgW, h: metric.bgH, lines: metric.lines
          };
          placed.push({ rect: pick.rect });
        } else {
          geom.label = {
            visible: false, x: 0, y: 0, w: metric.bgW, h: metric.bgH, lines: metric.lines
          };
        }
      });
    }

    function buildEdgeGeometries(visibleEdges, visibleNodes) {
      const result = new Map();
      const plans = layoutInfo.plans;
      const layerOf = layoutInfo.layerOf;
      const rowsMeta = layoutInfo.rowsMeta;
      const layerCount = layoutInfo.layers.length;
      if (!visibleEdges.length) return result;

      const portGroups = new Map();
      const specs = new Map();
      visibleEdges.forEach(function (edge) {
        const plan = plans.get(edge.key) || { type: 'gap', side: null };
        const fromLayer = layerOf.get(edge.from.key);
        const toLayer = layerOf.get(edge.to.key);
        const spec = {
          type: plan.type,
          side: plan.side || null,
          fromLayer: fromLayer,
          toLayer: toLayer,
          sameRowDirect: !!plan.sameRowDirect,
          outKind: 'bottom',
          inKind: 'top',
          outGap: fromLayer,
          inGap: toLayer - 1
        };
        if (plan.type === 'self') {
          specs.set(edge.key, spec);
          return;
        }
        if (plan.type === 'gap') {
          spec.outKind = 'bottom';
          spec.inKind = 'top';
          spec.outGap = fromLayer;
          spec.inGap = fromLayer;
        } else if (plan.type === 'helperSide' && plan.sameRowDirect) {
          const rightward = edge.to.box.cx > edge.from.box.cx;
          spec.outKind = rightward ? 'right' : 'left';
          spec.inKind = rightward ? 'left' : 'right';
          spec.side = rightward ? 'right' : 'left';
        } else if (plan.type === 'helperSide' && !plan.sameRowDirect) {
          const g = fromLayer < layerCount - 1 ? fromLayer : fromLayer - 1;
          spec.outKind = 'bottom';
          spec.inKind = 'bottom';
          spec.outGap = g;
          spec.inGap = g;
          spec.detour = true;
        } else {
          const side = plan.side || 'left';
          const upward = fromLayer > toLayer;
          spec.side = side;
          if (plan.fromDirect) spec.outKind = side;
          else if (upward) { spec.outKind = 'top'; spec.outGap = fromLayer - 1; }
          else { spec.outKind = 'bottom'; spec.outGap = fromLayer; }
          if (plan.toDirect) spec.inKind = side;
          else if (upward) { spec.inKind = 'bottom'; spec.inGap = toLayer; }
          else { spec.inKind = 'top'; spec.inGap = toLayer - 1; }
        }
        specs.set(edge.key, spec);
        if (spec.outKind === 'bottom' || spec.outKind === 'top') {
          pushMapList(portGroups, 'out:' + spec.outKind + ':' + edge.from.key, edge);
        }
        if (spec.inKind === 'bottom' || spec.inKind === 'top') {
          pushMapList(portGroups, 'in:' + spec.inKind + ':' + edge.to.key, edge);
        }
      });

      const ports = new Map();
      function portGroupKey(kind, role, nodeKey) {
        return role + ':' + kind + ':' + nodeKey;
      }
      visibleEdges.forEach(function (edge) {
        const spec = specs.get(edge.key);
        if (!spec) return;
        const ensure = function (role, kind, nodeKey) {
          const key = portGroupKey(kind, role, nodeKey);
          if (!portGroups.has(key)) portGroups.set(key, []);
          if (portGroups.get(key).indexOf(edge) === -1) portGroups.get(key).push(edge);
        };
        ensure('out', spec.outKind, edge.from.key);
        ensure('in', spec.inKind, edge.to.key);
      });
      portGroups.forEach(function (list, groupKey) {
        const firstColon = groupKey.indexOf(':');
        const secondColon = groupKey.indexOf(':', firstColon + 1);
        const role = groupKey.slice(0, firstColon);
        const kind = groupKey.slice(firstColon + 1, secondColon);
        const nodeKey = groupKey.slice(secondColon + 1);
        const node = byKey.get(nodeKey);
        if (!node || !node.box) return;
        const box = node.box;
        const horizontalPort = kind === 'bottom' || kind === 'top';
        const sorted = list.slice().sort(function (e1, e2) {
          const other1 = role === 'out' ? e1.to.box : e1.from.box;
          const other2 = role === 'out' ? e2.to.box : e2.from.box;
          if (horizontalPort) {
            if (Math.abs(other1.cx - other2.cx) > 0.5) return other1.cx - other2.cx;
          } else if (Math.abs(other1.cy - other2.cy) > 0.5) {
            return other1.cy - other2.cy;
          }
          return e1.idx - e2.idx;
        });
        const count = sorted.length;
        sorted.forEach(function (edge, idx) {
          let x, y;
          if (horizontalPort) {
            const spread = Math.min(box.w - 56, 38 * Math.max(0, count - 1));
            const offset = count === 1 ? 0 : (-spread / 2 + (idx * spread) / (count - 1));
            x = box.cx + offset;
            y = kind === 'bottom' ? box.bottom : box.top;
          } else {
            const spread = Math.min(box.h - 40, 22 * Math.max(0, count - 1));
            const offset = count === 1 ? 0 : (-spread / 2 + (idx * spread) / (count - 1));
            x = kind === 'left' ? box.left : box.right;
            y = box.cy + offset;
          }
          ports.set(role + ':' + edge.key, { x: round1(x), y: round1(y) });
        });
      });

      const sideEdges = [];
      visibleEdges.forEach(function (edge) {
        const spec = specs.get(edge.key);
        if (!spec || !spec.side) return;
        if (spec.type === 'self' || spec.type === 'gap' || spec.detour) return;
        if (spec.type === 'helperSide' && spec.sameRowDirect) return;
        sideEdges.push(edge);
      });
      const placedLanes = { left: [], right: [] };
      const laneX = new Map();
      sideEdges.sort(function (a, b) { return a.idx - b.idx; });
      sideEdges.forEach(function (edge) {
        const spec = specs.get(edge.key);
        const side = spec.side;
        const minL = Math.min(spec.fromLayer, spec.toLayer);
        const maxL = Math.max(spec.fromLayer, spec.toLayer);
        let extent = side === 'left' ? Infinity : -Infinity;
        for (let li = minL; li <= maxL; li += 1) {
          const row = layoutInfo.layers[li];
          if (!row) continue;
          row.forEach(function (node) {
            if (side === 'left') extent = Math.min(extent, node.box.left);
            else extent = Math.max(extent, node.box.right);
          });
        }
        if (!Number.isFinite(extent)) extent = 0;
        let x = side === 'left' ? extent - LAYOUT.gutterOffset : extent + LAYOUT.gutterOffset;
        const step = side === 'left' ? -LAYOUT.gutterStep : LAYOUT.gutterStep;
        let guard = 0;
        let conflict = true;
        while (conflict && guard < 80) {
          conflict = false;
          for (let i = 0; i < placedLanes[side].length; i += 1) {
            const other = placedLanes[side][i];
            const overlaps = !(maxL < other.minL - 1 || minL > other.maxL + 1);
            if (overlaps && Math.abs(other.x - x) < LAYOUT.gutterStep - 0.5) {
              x += step;
              conflict = true;
              break;
            }
          }
          guard += 1;
        }
        placedLanes[side].push({ x: x, minL: minL, maxL: maxL });
        laneX.set(edge.key, round1(x));
      });

      const gapItems = new Map();
      function addGapItem(g, item) {
        if (g < 0 || g >= rowsMeta.length - 1) return;
        pushMapList(gapItems, g, item);
      }
      visibleEdges.forEach(function (edge) {
        const spec = specs.get(edge.key);
        if (!spec || spec.type === 'self') return;
        const outP = ports.get('out:' + edge.key);
        const inP = ports.get('in:' + edge.key);
        if (!outP || !inP) return;
        if (spec.type === 'gap') {
          addGapItem(spec.outGap, {
            edge: edge, kind: 'gap', g: spec.outGap, x1: outP.x, x2: inP.x
          });
        } else if (spec.detour) {
          addGapItem(spec.outGap, {
            edge: edge, kind: 'detour', g: spec.outGap, x1: outP.x, x2: inP.x
          });
        } else {
          const lane = laneX.get(edge.key);
          const outIsSide = spec.outKind === 'left' || spec.outKind === 'right';
          const inIsSide = spec.inKind === 'left' || spec.inKind === 'right';
          if (!outIsSide) {
            addGapItem(spec.outGap, {
              edge: edge, kind: 'sideOut', g: spec.outGap, x1: outP.x, x2: lane
            });
          }
          if (!inIsSide) {
            addGapItem(spec.inGap, {
              edge: edge, kind: 'sideIn', g: spec.inGap, x1: lane, x2: inP.x
            });
          }
        }
      });
      const laneY = new Map();
      gapItems.forEach(function (items, g) {
        const rowAbove = rowsMeta[g];
        const rowBelow = rowsMeta[g + 1];
        if (!rowAbove || !rowBelow) return;
        const gapTop = rowAbove.bottom;
        const gapBottom = rowBelow.top;
        const gapCenter = (gapTop + gapBottom) / 2;
        const decorated = items.slice().sort(function (a, b) {
          if (Math.abs(a.x2 - b.x2) > 0.5) return b.x2 - a.x2;
          if (Math.abs(a.x1 - b.x1) > 0.5) return a.x1 - b.x1;
          return a.edge.idx - b.edge.idx;
        });
        const count = decorated.length;
        const usable = Math.max(0, gapBottom - gapTop - 40);
        const spread = count <= 1 ? 0 : Math.min(usable, (count - 1) * 10);
        const start = gapCenter - spread / 2;
        decorated.forEach(function (item, idx) {
          const y = count === 1 ? gapCenter : start + (spread * idx) / (count - 1);
          item.laneY = round1(y);
          laneY.set(item.edge.key + '|' + item.kind + '|' + item.g, round1(y));
        });
      });

      function laneYFor(edge, kind, g) {
        return laneY.get(edge.key + '|' + kind + '|' + g);
      }

      visibleEdges.forEach(function (edge) {
        const plan = plans.get(edge.key) || {};
        const spec = specs.get(edge.key);
        let points = [];
        if (plan.type === 'self' || (spec && spec.type === 'self')) {
          const b = edge.from.box;
          const outY = b.cy - Math.min(14, b.h * 0.16);
          const inY = b.cy + Math.min(14, b.h * 0.16);
          const loopX = b.right + 28;
          points = [
            { x: b.right, y: outY },
            { x: loopX, y: outY },
            { x: loopX, y: inY },
            { x: b.right, y: inY }
          ];
        } else if (!spec) {
          const a = edge.from.box, b = edge.to.box;
          points = [{ x: a.cx, y: a.bottom }, { x: b.cx, y: b.top }];
        } else if (spec.type === 'gap') {
          const outP = ports.get('out:' + edge.key);
          const inP = ports.get('in:' + edge.key);
          const y = laneYFor(edge, 'gap', spec.outGap);
          if (outP && inP && y !== undefined) {
            points = Math.abs(outP.x - inP.x) < 0.5
              ? [outP, inP]
              : [outP, { x: outP.x, y: y }, { x: inP.x, y: y }, inP];
          } else if (outP && inP) points = [outP, inP];
        } else if (spec.detour) {
          const outP = ports.get('out:' + edge.key);
          const inP = ports.get('in:' + edge.key);
          const y = laneYFor(edge, 'detour', spec.outGap);
          if (outP && inP && y !== undefined) {
            points = [outP, { x: outP.x, y: y }, { x: inP.x, y: y }, inP];
          } else if (outP && inP) points = [outP, inP];
        } else if (spec.type === 'helperSide' && (spec.outKind === 'left' || spec.outKind === 'right')) {
          const outP = ports.get('out:' + edge.key);
          const inP = ports.get('in:' + edge.key);
          if (outP && inP) {
            if (Math.abs(outP.y - inP.y) < 0.5) points = [outP, inP];
            else {
              const midX = round1((outP.x + inP.x) / 2);
              points = [outP, { x: midX, y: outP.y }, { x: midX, y: inP.y }, inP];
            }
          }
        } else {
          const outP = ports.get('out:' + edge.key);
          const inP = ports.get('in:' + edge.key);
          const lane = laneX.get(edge.key);
          if (outP && inP && lane !== undefined) {
            const outIsSide = spec.outKind === 'left' || spec.outKind === 'right';
            const inIsSide = spec.inKind === 'left' || spec.inKind === 'right';
            points.push(outP);
            if (!outIsSide) {
              const oy = laneYFor(edge, 'sideOut', spec.outGap);
              if (oy !== undefined) {
                points.push({ x: outP.x, y: oy });
                points.push({ x: lane, y: oy });
              } else {
                points.push({ x: lane, y: outP.y });
              }
            } else {
              points.push({ x: lane, y: outP.y });
            }
            if (!inIsSide) {
              const iy = laneYFor(edge, 'sideIn', spec.inGap);
              if (iy !== undefined) {
                points.push({ x: lane, y: iy });
                points.push({ x: inP.x, y: iy });
                points.push(inP);
              } else {
                points.push({ x: lane, y: inP.y });
                points.push(inP);
              }
            } else {
              points.push({ x: lane, y: inP.y });
              points.push(inP);
            }
          } else if (outP && inP) {
            points = [outP, inP];
          }
        }
        const pts = simplifyPoints(points);
        if (pts.length < 2) return;
        result.set(edge.key, {
          edgeKey: edge.key,
          points: pts,
          d: 'M ' + pts.map(function (p) { return p.x + ' ' + p.y; }).join(' L '),
          routeType: plan.type || 'gap',
          plan: plan,
          label: null
        });
      });
      placeEdgeLabels(visibleEdges, result, visibleNodes);
      return result;
    }

    function createDefs(patternId, markerPrefix, clipId) {
      const defs = svgEl('defs');
      const pattern = svgEl('pattern', {
        id: patternId,
        width: 24,
        height: 24,
        patternUnits: 'userSpaceOnUse'
      });
      pattern.appendChild(svgEl('circle', { cx: 1.5, cy: 1.5, r: 1, class: 'os-cc-grid-dot' }));
      defs.appendChild(pattern);

      const clip = svgEl('clipPath', { id: clipId });
      clip.appendChild(svgEl('rect', { x: 0, y: 0, width: 0, height: 0 }));
      defs.appendChild(clip);

      ['schedule', 'callback', 'errback', 'call', 'memory', 'unknown', 'ownership'].forEach(function (tone) {
        const marker = svgEl('marker', {
          id: markerPrefix + tone,
          viewBox: '0 0 10 10',
          refX: 8.8,
          refY: 5,
          markerWidth: 7,
          markerHeight: 7,
          orient: 'auto',
          markerUnits: 'strokeWidth'
        });
        marker.appendChild(svgEl('path', {
          d: 'M 0 0 L 10 5 L 0 10 z',
          class: 'os-cc-arrow os-cc-arrow-' + tone
        }));
        defs.appendChild(marker);
      });
      return defs;
    }

    function renderEdge(edge, geometry, markerPrefix) {
      const label = edgeLabelInfo(edge);
      const tone = label.tone;
      const plan = layoutInfo.plans.get(edge.key) || {};
      const routeType = plan.type || (geometry && geometry.routeType) || 'gap';
      const ownership = isOwnershipEdge(edge);
      const feedbackLoop = edge.kind === 'callback' && routeType === 'feedback';
      const geomLabel = geometry && geometry.label;
      const labelVisible = !geomLabel || geomLabel.visible;
      const labelSuppressed = labelVisible && state.labelSuppressed && state.labelSuppressed.has(edge.key);
      const edgeClass = 'os-cc-edge os-cc-edge-' + safeToken(tone) +
        (ownership ? ' os-cc-edge-ownership' : '') +
        (feedbackLoop ? ' os-cc-edge-feedback' : '') +
        (edge.kind === 'errback' ? ' os-cc-edge-errback-route' : '') +
        (labelSuppressed ? ' os-cc-edge-label-suppressed' : '');
      const g = svgEl('g', {
        class: edgeClass,
        'data-edge-id': edge.id,
        'data-edge-kind': edge.kind,
        'data-edge-route': routeType,
        'data-from': edge.from.id,
        'data-to': edge.to.id,
        'data-label-omitted': labelVisible ? 'false' : 'true',
        'data-label-suppressed': labelSuppressed ? 'true' : 'false'
      });
      const title = svgEl('title');
      if (edgeKindMeta(edge.kind)) {
        const titleParts = [label.lines.join(' / ')];
        if (label.tip && titleParts[0].indexOf(label.tip) === -1) titleParts.push(label.tip);
        const edgeCertainty = safeCertaintyText(edge.raw.certainty);
        if (edgeCertainty) titleParts.push('确定性 ' + edgeCertainty);
        title.textContent = titleParts.join(' · ') + safeEdgeAnchorText(edge.raw.anchor, edge, sourceMap);
      } else {
        const why = str(edge.raw.why, '');
        const edgeAnchor = isObj(edge.raw.anchor) ? edge.raw.anchor : null;
        const anchorText = edgeAnchor && edgeAnchor.path
          ? ' · ' + str(edgeAnchor.path) + ':' + str(edgeAnchor.startLine, '?')
          : '';
        title.textContent = label.lines.join(' / ') + (why ? ' · ' + why : '') + anchorText;
      }
      g.appendChild(title);

      g.appendChild(svgEl('path', {
        class: 'os-cc-edge-path os-cc-edge-path-' + safeToken(tone),
        d: geometry.d,
        fill: 'none',
        'marker-end': 'url(#' + markerPrefix + (ownership ? 'ownership' : tone) + ')'
      }));

      if (labelVisible) {
        const screen = edgeScreenLabel(edge);
        const shownLines = screen.lines;
        const bgW = geomLabel ? geomLabel.w : screen.bgW;
        const bgH = geomLabel ? geomLabel.h : screen.bgH;
        const lx = geomLabel ? geomLabel.x : ((geometry && geometry.labelX) || 0);
        const ly = geomLabel ? geomLabel.y : ((geometry && geometry.labelY) || 0);
        const lg = svgEl('g', {
          class: 'os-cc-edge-label',
          transform: 'translate(' + lx + ' ' + ly + ')'
        });
        lg.appendChild(svgEl('rect', {
          class: 'os-cc-edge-label-bg',
          x: -bgW / 2,
          y: -bgH / 2,
          width: bgW,
          height: bgH,
          rx: 5
        }));
        const textEl = svgEl('text', {
          class: 'os-cc-edge-label-text',
          x: 0,
          y: 0,
          'text-anchor': 'middle'
        });
        shownLines.forEach(function (line, idx) {
          const ty = idx === 0
            ? (shownLines.length === 1 ? 4 : -3)
            : (idx === 1 ? 11 : 25);
          textEl.appendChild(svgEl('tspan', { x: 0, y: ty }, line));
        });
        lg.appendChild(textEl);
        g.appendChild(lg);
      }
      return g;
    }

    function renderNode(node) {
      const view = viewOf(node);
      const box = node.box;
      const isSelected = state.selectedKey === node.key;
      const safeNodeView = isSafeSemanticNode(node) || !!view.rule;
      const annActive = annotationDisplayActive();
      const ann = annActive ? annotationFor(node) : null;
      const annIsAi = !!(ann && ann.origin === 'ai');
      // Browser actions reuse the legacy memory class for compatibility; this marker lets CSS keep them neutral.
      const neutralActionCard = node.category === 'action';
      const ariaBase = safeNodeView
        ? conciseParts([view.searchName, view.semanticNote, view.line1, view.line2]).join('，')
        : view.typeLabel + '，' + view.searchName + '，' + (view.line1 || '');
      const ariaText = ann
        ? (annIsAi
          ? 'AI 解读：' + ann.titleZh + '；' + ann.sourceLabel + '；原名：' + ariaBase
          : '中文解读：' + ann.titleZh + '；原名：' + ariaBase)
        : ariaBase;
      const g = svgEl('g', {
        class: 'os-cc-node os-cc-node-' + safeToken(visualNodeCategory(node.category)) +
          (neutralActionCard ? ' os-cc-node-neutral-card' : '') +
          (annIsAi ? ' os-cc-node-ai-annotated' : '') +
          (isSelected ? ' os-cc-node-selected' : ''),
        'data-node-key': node.key,
        'data-node-id': node.id,
        'data-node-kind': node.kind,
        'data-annotation-origin': annIsAi ? 'ai' : null,
        tabindex: 0,
        role: 'button',
        'aria-pressed': isSelected ? 'true' : 'false',
        'aria-label': ariaText + '，按回车选中'
      });
      const tooltip = svgEl('title');
      if (safeNodeView) {
        const nodeCertainty = safeCertaintyText(node.raw.certainty);
        tooltip.textContent = conciseParts([
          ann ? (annIsAi ? 'AI 解读：' : '中文解读：') + ann.titleZh : '',
          ann ? ann.evidenceSummary : '',
          ann && annIsAi ? ann.sourceLabel : '',
          view.searchName, view.semanticNote, view.line1, view.line2,
          nodeCertainty ? '确定性 ' + nodeCertainty : ''
        ]).join(' · ');
      } else {
        tooltip.textContent = [
          ann ? (annIsAi ? 'AI 解读：' : '中文解读：') + ann.titleZh : '',
          ann ? ann.evidenceSummary : '',
          ann && annIsAi ? ann.sourceLabel : '',
          view.searchName, view.kicker, view.line1, view.line2, node.raw.why
        ].filter(Boolean).join(' · ');
      }
      g.appendChild(tooltip);

      g.appendChild(svgEl('rect', {
        class: 'os-cc-node-box',
        x: box.left,
        y: box.top,
        width: box.w,
        height: box.h,
        rx: 10
      }));
      g.appendChild(svgEl('line', {
        class: 'os-cc-node-accent',
        x1: box.left + 9,
        y1: box.top + 16,
        x2: box.left + 9,
        y2: box.bottom - 16
      }));

      const textX = box.left + 20;
      const badgeFont = 10;
      const badgeW = Math.max(34, textWidthPx(view.badge, badgeFont) + 16);
      const badgeH = 19;
      const badgeX = box.right - 13 - badgeW;
      const badgeY = box.top + 9;
      g.appendChild(svgEl('rect', {
        class: 'os-cc-node-badge-bg os-cc-badge-bg-' + safeToken(view.badgeTone),
        x: badgeX,
        y: badgeY,
        width: badgeW,
        height: badgeH,
        rx: 9.5
      }));
      g.appendChild(svgEl('text', {
        class: 'os-cc-node-badge-text os-cc-badge-text-' + safeToken(view.badgeTone),
        x: badgeX + badgeW / 2,
        y: badgeY + 13.2,
        'text-anchor': 'middle'
      }, fitText(view.badge, badgeW - 10, badgeFont)));

      // ANN5: compact top-bar AI marker sits left of the role badge; full source text stays in ARIA/tooltip/inspector.
      const aiChipFont = 8.5;
      const aiChipMaxW = Math.max(28, badgeX - textX - 28);
      const aiChipText = annIsAi ? fitText(ANNOTATION_AI_CHIP_LABEL, aiChipMaxW - 10, aiChipFont) : '';
      const aiChipW = annIsAi ? Math.min(aiChipMaxW, Math.ceil(textWidthPx(ANNOTATION_AI_CHIP_LABEL, aiChipFont)) + 14) : 0;
      const aiChipLeft = badgeX - 7 - aiChipW;
      if (annIsAi) {
        g.appendChild(svgEl('rect', {
          class: 'os-cc-node-ai-chip-bg',
          x: aiChipLeft,
          y: badgeY,
          width: aiChipW,
          height: badgeH,
          rx: 9.5
        }));
        g.appendChild(svgEl('text', {
          class: 'os-cc-node-ai-source os-cc-node-ai-chip-text',
          x: aiChipLeft + aiChipW / 2,
          y: badgeY + 12.9,
          'text-anchor': 'middle'
        }, aiChipText));
      }

      const kickerMax = Math.max(40, (annIsAi ? aiChipLeft - 10 : badgeX - 8) - textX);
      g.appendChild(svgEl('text', {
        class: 'os-cc-node-kicker',
        x: textX,
        y: box.top + (node.category === 'request' ? 22 : 21)
      }, fitText(view.kicker, kickerMax, 10.5)));

      const innerW = box.w - 32;
      const isRequest = node.category === 'request';
      const isMemory = node.category === 'memory' || node.category === 'yield' ||
        node.category === 'persist' || node.category === 'action';
      const isUnknown = node.category === 'unknown' || node.category === 'other';
      const isScript = node.category === 'script';
      const showMethodLine = !!(ann && !isRequest && !isMemory && !isUnknown && !isScript &&
        (node.kind === 'entry' || node.kind === 'function'));
      const titleY = box.top + (isRequest ? 50 : (isMemory ? 47 : 49));
      const titleSize = isRequest ? 15.5 : 15;
      const originalTitle = fitText(view.cardTitle || view.title, innerW, titleSize);
      if (ann) {
        const zhTitleFit = fitChineseTitle(ann.titleZh, innerW, titleSize);
        g.appendChild(svgEl('text', {
          class: 'os-cc-node-title os-cc-node-title-zh',
          x: textX,
          y: titleY,
          'font-size': zhTitleFit.fontSize
        }, zhTitleFit.text));
      } else {
        g.appendChild(svgEl('text', {
          class: 'os-cc-node-title',
          x: textX,
          y: titleY
        }, originalTitle));
      }

      const line1Y = box.top + (isRequest ? 74 : (isMemory ? 66 : ((isUnknown || isScript) ? 67
        : (showMethodLine ? 66 : 70))));
      g.appendChild(svgEl('text', {
        class: 'os-cc-node-line1',
        x: textX,
        y: line1Y
      }, fitText(view.line1, innerW, 11.5)));

      if (showMethodLine) {
        const methodDisplay = (view.ownerHint && view.cardTitle)
          ? (view.ownerHint + '.' + view.cardTitle)
          : (view.cardTitle || view.title);
        const methodLabel = (node.kind === 'entry' ? '入口 ' : '方法 ') + methodDisplay;
        g.appendChild(svgEl('text', {
          class: 'os-cc-node-line2 os-cc-node-method-line',
          x: textX,
          y: box.top + 82
        }, fitText(methodLabel, innerW, 10.5)));
      } else if (view.line2 && (isRequest || isMemory || isUnknown || isScript)) {
        g.appendChild(svgEl('text', {
          class: 'os-cc-node-line2',
          x: textX,
          y: box.top + (isRequest ? 96 : 82)
        }, fitText(view.line2, innerW, 10.5)));
      }
      return g;
    }

    function updateCyAttributes() {
      root.setAttribute('data-os-cc-engine', cy ? 'cytoscape-headless' : 'fallback');
      root.setAttribute('data-os-cc-layout-seed', 'none');
      root.setAttribute('data-os-cc-cy-nodes', String(cy ? cy.nodes().length : 0));
      root.setAttribute('data-os-cc-cy-edges', String(cy ? cy.edges().length : 0));
      root.setAttribute('data-os-cc-total-nodes', String(orderedNodes.length));
      root.setAttribute('data-os-cc-visible-nodes', String(state.visibleKeys.size));
      root.setAttribute('data-os-cc-focused', focusMode ? 'true' : 'false');
      root.setAttribute('data-os-cc-readable-focus', state.readableFocusActive ? 'true' : 'false');
      root.setAttribute('data-os-cc-view-mode', focusMode
        ? 'neighborhood'
        : (state.readableFocusActive ? (state.viewMode || 'focus') : 'fit'));
      root.setAttribute('data-os-cc-version', versionLabel);
    }

    function renderCanvas(resetView) {
      if (state.destroyed) return;
      cancelLocateMotion();
      computeVisibleKeys();
      const visibleNodes = visibleNodeList();
      const visibleEdges = visibleEdgeList();
      state.edgeGeoms = buildEdgeGeometries(visibleEdges, visibleNodes);

      if (resetView || !state.view) {
        state.fitView = fitForVisible(false);
        evaluateReadableFocus();
        if (state.readableFocusActive) {
          state.fitView = fitForVisible(true);
          const v = state.mainFocusView;
          state.view = { x: v.x, y: v.y, w: v.w, h: v.h };
        } else {
          state.view = { x: state.fitView.x, y: state.fitView.y, w: state.fitView.w, h: state.fitView.h };
        }
      }
      state.labelSuppressed = computeSuppressedLabelKeys();

      clearEl(svg);
      const patternId = instanceId + '-grid';
      const markerPrefix = instanceId + '-arrow-';
      const clipId = instanceId + '-view-clip';
      const defs = createDefs(patternId, markerPrefix, clipId);
      state.viewportClipRect = defs.querySelector('clipPath rect');
      svg.appendChild(defs);
      svg.appendChild(svgEl('rect', {
        class: 'os-cc-canvas-bg',
        x: -5000,
        y: -5000,
        width: 20000,
        height: 20000,
        fill: 'url(#' + patternId + ')'
      }));

      const edgeLayer = svgEl('g', { class: 'os-cc-edge-layer' });
      visibleEdges.forEach(function (edge) {
        const geometry = state.edgeGeoms.get(edge.key);
        if (!geometry) return;
        edgeLayer.appendChild(renderEdge(edge, geometry, markerPrefix));
      });

      const nodeLayer = svgEl('g', { class: 'os-cc-node-layer' });
      visibleNodes.forEach(function (node) {
        nodeLayer.appendChild(renderNode(node));
      });
      const viewportLayer = svgEl('g', { class: 'os-cc-viewport-layer', 'clip-path': 'url(#' + clipId + ')' });
      viewportLayer.appendChild(edgeLayer);
      viewportLayer.appendChild(nodeLayer);
      svg.appendChild(viewportLayer);

      applyViewBox();
      updateCyAttributes();
      renderChrome();
      const stageNow = stageSize();
      state.lastStageKey = stageNow.w + 'x' + stageNow.h;
    }

    // ---------- Inspector rendering ----------
    function addFact(dl, label, value, tone) {
      const dt = el('dt', 'os-cc-fact-label', label);
      const dd = el('dd', 'os-cc-fact-value' + (tone ? ' os-cc-fact-' + safeToken(tone) : ''), value);
      dl.appendChild(dt);
      dl.appendChild(dd);
    }

    function renderFacts(node) {
      const raw = node.raw;
      const dl = el('dl', 'os-cc-facts');
      const semanticMeta = safeSemanticMeta(node);
      if (node.kind === 'browser_script') {
        const view = viewOf(node);
        addFact(dl, '节点种类', node.kind);
        addFact(dl, '类型', semanticMeta ? semanticMeta.typeLabel : '未知脚本类型');
        if (semanticMeta && semanticMeta.framework) addFact(dl, '框架', semanticMeta.framework);
        if (semanticMeta && semanticMeta.roleLabel) addFact(dl, '角色', semanticMeta.roleLabel);
        if (semanticMeta && semanticMeta.domainLabel) addFact(dl, '所属域', semanticMeta.domainLabel);
        addFact(dl, '语义', semanticMeta ? semanticMeta.semantic : '未识别的脚本规则');
        if (semanticMeta) addFact(dl, '来源规则', view.rule || ruleOf(raw));
        addFact(dl, '文件', managedPath(node.path) || '路径未知');
        addFact(dl, '位置', node.anchorInfo.ok && managedPath(node.anchorInfo.path) ? formatSpan(node.anchorInfo) : '锚点无效');
        const cert = safeCertaintyText(raw.certainty);
        if (cert) addFact(dl, '确定性', cert);
      } else if (semanticMeta) {
        const view = viewOf(node);
        const pwAsyncAction = isPlaywrightAsyncActionNode(node);
        addFact(dl, '节点种类', node.kind);
        if (semanticMeta.framework) addFact(dl, '框架', semanticMeta.framework);
        else if (pwAsyncAction) addFact(dl, '框架', 'Playwright');
        if (semanticMeta.framework && view.rule) addFact(dl, '来源规则', view.rule);
        else if (pwAsyncAction && view.rule) addFact(dl, '来源规则', view.rule);
        addFact(dl, '语义', semanticMeta.semantic);
        if (PLAYWRIGHT_NODE_KINDS.has(node.kind)) {
          addFact(dl, '动作名称', semanticMeta.typeLabel);
          if (node.kind !== 'browser_return') {
            addFact(dl, '公开 API', view.apiId || '未提供公开标识');
          }
        }
        if (pwAsyncAction) addFact(dl, 'await 语义', PLAYWRIGHT_ASYNC_AWAIT_NOTE);
        addFact(dl, '文件', managedPath(node.path) || '路径未知');
        addFact(dl, '位置', node.anchorInfo.ok && managedPath(node.anchorInfo.path) ? formatSpan(node.anchorInfo) : '锚点无效');
        const cert = safeCertaintyText(raw.certainty);
        if (cert) addFact(dl, '确定性', cert);
      } else if (node.category === 'request') {
        const req = getRequestInfo(node);
        addFact(dl, '请求', req.api + (req.urlText ? ' · URL ' + req.urlText : ''));
        if (req.unbound) {
          addFact(dl, '回调', '未静态绑定' + (req.callbackExpression ? ' · ' + req.callbackExpression : ''), 'warn');
        } else {
          const targetName = req.targetNode ? viewOf(req.targetNode).searchName : (req.callbackExpression || '静态目标');
          addFact(dl, '成功回调', (req.callbackExpression || 'callback') + ' → ' + targetName);
        }
        if (req.errbackExpression || req.errbackNode) {
          addFact(dl, '失败回调', req.errbackExpression + (req.errbackNode ? ' → ' + viewOf(req.errbackNode).searchName : ''));
        }
        addFact(dl, '调度语义', req.scheduleEdge
          ? '由 ' + viewOf(req.scheduleEdge.from).searchName + ' yield 提交 Scheduler；回调为异步语义，非立即调用'
          : '静态请求节点；回调为异步语义，非立即调用');
        if (req.pagination) {
          if (req.paginationCandidate) {
            addFact(dl, '分页判定', '分页候选 · 依据：' + req.paginationBasis.join('、'), 'ok');
          } else {
            addFact(dl, '分页判定', '未标为分页候选' + (req.pagination.reason ? ' · ' + str(req.pagination.reason) : ''));
          }
        }
        if (Array.isArray(raw.guards) && raw.guards.length) {
          const guards = raw.guards.map(function (g) {
            if (!isObj(g)) return str(g);
            return str(g.kind, 'guard') + ' ' + str(g.expr, '') + (g.line ? '（L' + g.line + '）' : '');
          }).join('；');
          addFact(dl, '守卫', guards);
        }
      } else if (node.category === 'memory') {
        addFact(dl, '语义', '写入内存（仅证明内存容器修改，不声称入库）');
        addFact(dl, '容器', [str(raw.container, '未命名'), str(raw.containerKind), str(raw.containerScope)].filter(Boolean).join(' · '));
        addFact(dl, '操作', str(raw.api, '写入'));
        if (raw.persistent === false) {
          addFact(dl, '持久化', '否 · 仅证明修改内存容器，不声称入库', 'warn');
        } else if (raw.persistent === true) {
          addFact(dl, '持久化', '快照声明 persistent=true（仍为静态证据）');
        } else {
          addFact(dl, '持久化', '未提供证据 · 不声称入库');
        }
      } else if (node.category === 'unknown' || node.category === 'other') {
        if (node.category === 'other') addFact(dl, '节点种类', str(node.kind, '未标注'), 'warn');
        if (raw.role) addFact(dl, '角色', str(raw.role));
        if (raw.expression) addFact(dl, '表达式', str(raw.expression), 'warn');
        addFact(dl, '原因', str(raw.reason || raw.why || '未静态绑定'), 'warn');
      } else if (isPlaywrightAsyncFunction(node)) {
        const view = viewOf(node);
        addFact(dl, '语义', PLAYWRIGHT_ASYNC_FUNCTION_LABEL);
        addFact(dl, '框架', 'Playwright');
        addFact(dl, '来源规则', view.rule || playwrightAsyncRuleOf(node));
        addFact(dl, 'await 语义', PLAYWRIGHT_ASYNC_AWAIT_NOTE);
        const cert = safeCertaintyText(raw.certainty);
        if (cert) addFact(dl, '确定性', cert);
      } else if (isPlaywrightSyncFunction(node)) {
        const view = viewOf(node);
        addFact(dl, '语义', '含 Playwright 操作的普通函数');
        addFact(dl, '来源规则', view.rule || playwrightSyncRuleOf(node));
        const cert = safeCertaintyText(raw.certainty);
        if (cert) addFact(dl, '确定性', cert);
      } else if (isDrissionSyncFunction(node)) {
        const view = viewOf(node);
        addFact(dl, '语义', '含 DrissionPage 操作的普通函数');
        addFact(dl, '框架', 'DrissionPage');
        addFact(dl, '来源规则', view.rule || drissionFunctionRuleOf(node));
        const cert = safeCertaintyText(raw.certainty);
        if (cert) addFact(dl, '确定性', cert);
      } else {
        if (raw.signature !== undefined && raw.signature !== null) addFact(dl, '签名', '(' + str(raw.signature) + ')');
        if (Array.isArray(raw.roles) && raw.roles.length) addFact(dl, '角色', raw.roles.map(str).join(' · '));
        if (raw.isSpider === true) addFact(dl, '来源', 'Spider 入口方法');
      }
      if (!dl.childNodes.length) return null;
      return dl;
    }

    function renderCandidatePanel(lineNo, candidates) {
      const panel = el('div', 'os-cc-candidate-panel');
      panel.setAttribute('role', 'group');
      panel.setAttribute('aria-label', '第 ' + lineNo + ' 行候选节点');
      panel.appendChild(el('div', 'os-cc-candidate-title', '第 ' + lineNo + ' 行 · ' + candidates.length + ' 个候选节点，请选择要定位的节点'));
      candidates.forEach(function (node) {
        const view = viewOf(node);
        const b = makeButton('os-cc-candidate', '');
        b.setAttribute('data-node-key', node.key);
        b.appendChild(el('span', 'os-cc-candidate-name', view.searchName));
        const meta = view.typeLabel + ' · ' + formatSpan(node.anchorInfo) +
          (state.selectedKey === node.key ? ' · 当前' : '');
        b.appendChild(el('span', 'os-cc-candidate-meta', meta));
        panel.appendChild(b);
      });
      return panel;
    }

    // RD18: single per-mount current-file source code DOM memo (reused only in source view).
    let codeMemo = null;

    function codeLineActiveMark(anchor, lineNo, text) {
      if (!anchor || lineNo < anchor.startLine || lineNo > anchor.endLine) return null;
      const len = text.length;
      const start = clamp(lineNo === anchor.startLine ? anchor.startColumn : 0, 0, len);
      const end = clamp(lineNo === anchor.endLine ? anchor.endColumn : len, start, len);
      return end > start ? { start: start, end: end } : false;
    }

    function sameCodeLineActiveMark(left, right) {
      if (left === null || right === null) return left === right;
      if (left === false || right === false) return left === right;
      return left.start === right.start && left.end === right.end;
    }

    function repaintCodeLine(record, mark) {
      const row = record.row;
      const lineCode = record.lineCode;
      const text = record.text;
      clearEl(lineCode);
      if (record.emptyMark && record.emptyMark.parentNode === row) {
        row.removeChild(record.emptyMark);
      }
      record.emptyMark = null;
      row.classList.remove('os-cc-code-line-active');
      if (mark !== null) {
        if (mark) {
          if (mark.start > 0) lineCode.appendChild(document.createTextNode(text.slice(0, mark.start)));
          lineCode.appendChild(el('mark', 'os-cc-line-mark', text.slice(mark.start, mark.end)));
          if (mark.end < text.length) lineCode.appendChild(document.createTextNode(text.slice(mark.end)));
        } else if (text.length) {
          lineCode.appendChild(document.createTextNode(text));
        }
        row.classList.add('os-cc-code-line-active');
        if (!text.length) {
          const emptyMark = el('span', 'os-cc-line-empty-mark', '');
          row.appendChild(emptyMark);
          record.emptyMark = emptyMark;
        }
      } else if (text.length) {
        lineCode.appendChild(document.createTextNode(text));
      }
    }

    function anchorLineRange(anchor, lineCount) {
      if (!anchor) return null;
      if (!Number.isInteger(anchor.startLine) || !Number.isInteger(anchor.endLine)) return { fallback: true };
      const start = Math.max(1, anchor.startLine);
      const end = Math.min(lineCount, anchor.endLine);
      return start <= end ? { start: start, end: end } : null;
    }

    function addLineRange(target, from, to) {
      for (let lineNo = from; lineNo <= to; lineNo += 1) target.add(lineNo);
    }

    function addLineRangeDifference(target, range, otherRange) {
      if (!range) return;
      if (!otherRange) {
        addLineRange(target, range.start, range.end);
        return;
      }
      if (range.end < otherRange.start || range.start > otherRange.end) {
        addLineRange(target, range.start, range.end);
        return;
      }
      if (range.start < otherRange.start) addLineRange(target, range.start, otherRange.start - 1);
      if (range.end > otherRange.end) addLineRange(target, otherRange.end + 1, range.end);
    }

    function updateReusedCodeLineHighlights(memo, nextAnchor) {
      const lineCount = memo.records.length;
      const prevAnchor = memo.activeAnchor;
      if (prevAnchor === nextAnchor) return;
      const prevRange = anchorLineRange(prevAnchor, lineCount);
      const nextRange = anchorLineRange(nextAnchor, lineCount);
      if ((prevRange && prevRange.fallback) || (nextRange && nextRange.fallback)) {
        for (let idx = 0; idx < lineCount; idx += 1) {
          const record = memo.records[idx];
          const prevMark = codeLineActiveMark(prevAnchor, record.lineNo, record.text);
          const nextMark = codeLineActiveMark(nextAnchor, record.lineNo, record.text);
          if (!sameCodeLineActiveMark(prevMark, nextMark)) repaintCodeLine(record, nextMark);
        }
      } else {
        const changedLines = new Set();
        addLineRangeDifference(changedLines, prevRange, nextRange);
        addLineRangeDifference(changedLines, nextRange, prevRange);
        [prevAnchor, nextAnchor].forEach(function (anchor) {
          if (!anchor) return;
          if (Number.isInteger(anchor.startLine)) changedLines.add(anchor.startLine);
          if (Number.isInteger(anchor.endLine)) changedLines.add(anchor.endLine);
        });
        changedLines.forEach(function (lineNo) {
          if (lineNo < 1 || lineNo > lineCount) return;
          const record = memo.records[lineNo - 1];
          const prevMark = codeLineActiveMark(prevAnchor, lineNo, record.text);
          const nextMark = codeLineActiveMark(nextAnchor, lineNo, record.text);
          if (!sameCodeLineActiveMark(prevMark, nextMark)) repaintCodeLine(record, nextMark);
        });
      }
      memo.activeAnchor = nextAnchor;
    }

    function updateReusedCodeCandidatePanel(memo, candidateSource) {
      if (memo.panel && memo.panel.parentNode === memo.codeEl) {
        memo.codeEl.removeChild(memo.panel);
      }
      memo.panel = null;
      const lineNo = state.openCandidateLine;
      if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > memo.records.length) return;
      const record = memo.records[lineNo - 1];
      if (!record.canLocate || !(record.candidateCount > 1)) return;
      const panel = renderCandidatePanel(lineNo, candidateSource.get(lineNo) || []);
      const next = record.row.nextSibling;
      if (next) memo.codeEl.insertBefore(panel, next);
      else memo.codeEl.appendChild(panel);
      memo.panel = panel;
    }

    function renderCodeLines(lines, candidateIndex, activeAnchor) {
      const candidateSource = arguments[1];
      const canUseMemo = !!state.inspectorOpen;
      if (!canUseMemo) {
        codeMemo = null;
      } else if (codeMemo && codeMemo.lines === lines &&
          codeMemo.candidateIndex === candidateSource && codeMemo.path === state.currentFile) {
        const reusedCodeEl = codeMemo.codeEl;
        updateReusedCodeLineHighlights(codeMemo, activeAnchor);
        updateReusedCodeCandidatePanel(codeMemo, candidateSource);
        return reusedCodeEl;
      }
      const codeEl = el('div', 'os-cc-code');
      codeEl.setAttribute('role', 'region');
      codeEl.setAttribute('aria-label', state.currentFile + ' 源码，共 ' + lines.length + ' 行');
      const lineRecords = [];

      lines.forEach(function (text, idx) {
        const lineNo = idx + 1;
        const candidateCount = candidateIndex.countAt(lineNo);
        const canLocate = candidateCount > 0 && !versionMismatch;
        const row = el('div', 'os-cc-code-line');
        row.setAttribute('data-line', String(lineNo));
        if (canLocate) {
          row.classList.add('os-cc-code-line-linked');
          row.setAttribute('role', 'button');
          row.setAttribute('tabindex', '0');
          row.setAttribute('aria-label', '第 ' + lineNo + ' 行，' + candidateCount + ' 个候选节点，点击定位');
        }
        const noEl = el('span', 'os-cc-line-no', String(lineNo));
        if (canLocate) noEl.appendChild(el('span', 'os-cc-line-dot', ''));
        row.appendChild(noEl);

        const lineCode = el('code', 'os-cc-line-code');
        let isActive = false;
        if (activeAnchor && lineNo >= activeAnchor.startLine && lineNo <= activeAnchor.endLine) {
          const len = text.length;
          const start = clamp(lineNo === activeAnchor.startLine ? activeAnchor.startColumn : 0, 0, len);
          const end = clamp(lineNo === activeAnchor.endLine ? activeAnchor.endColumn : len, start, len);
          if (end > start) {
            if (start > 0) lineCode.appendChild(document.createTextNode(text.slice(0, start)));
            lineCode.appendChild(el('mark', 'os-cc-line-mark', text.slice(start, end)));
            if (end < len) lineCode.appendChild(document.createTextNode(text.slice(end)));
          } else if (len) {
            lineCode.appendChild(document.createTextNode(text));
          }
          row.classList.add('os-cc-code-line-active');
          isActive = true;
        } else if (text.length) {
          lineCode.appendChild(document.createTextNode(text));
        }
        row.appendChild(lineCode);
        let emptyMark = null;
        if (isActive && !text.length) {
          emptyMark = el('span', 'os-cc-line-empty-mark', '');
          row.appendChild(emptyMark);
        }
        codeEl.appendChild(row);
        lineRecords.push({
          lineNo: lineNo,
          text: text,
          row: row,
          lineCode: lineCode,
          emptyMark: emptyMark,
          canLocate: canLocate,
          candidateCount: typeof candidateCount === 'number' ? candidateCount : -1
        });

        if (state.openCandidateLine === lineNo && canLocate && candidateCount > 1) {
          codeEl.appendChild(renderCandidatePanel(lineNo, candidateIndex.get(lineNo) || []));
        }
      });
      let candidatePanel = null;
      const openLine = state.openCandidateLine;
      if (Number.isInteger(openLine) && openLine >= 1 && openLine <= lineRecords.length) {
        const panelAfter = lineRecords[openLine - 1].row.nextSibling;
        if (panelAfter && panelAfter.classList && panelAfter.classList.contains('os-cc-candidate-panel')) {
          candidatePanel = panelAfter;
        }
      }
      if (canUseMemo) {
        codeMemo = {
          lines: lines,
          candidateIndex: candidateSource,
          path: state.currentFile,
          codeEl: codeEl,
          records: lineRecords,
          activeAnchor: activeAnchor,
          panel: candidatePanel
        };
      }
      return codeEl;
    }

    function renderSourceBody(body, node) {
      const raw = node.raw;
      const details = detailsFor(node);
      const view = viewOf(node);

      const why = isSafeSemanticNode(node) || view.rule ? '' : str(raw.why, '');
      if (why) {
        const whyEl = el('p', 'os-cc-why', why);
        body.appendChild(whyEl);
      }

      const facts = renderFacts(node);
      if (facts) body.appendChild(facts);

      if (!annotationsEnabled) {
        body.appendChild(el('div', 'os-cc-anno-note os-cc-anno-note-disabled',
          '中文解读已停用：版本不一致或版本未标注，未生成规则解读。'));
      } else if (annotationDisplayActive()) {
        const ann = annotationFor(node);
        if (ann) {
          const annIsAi = ann.origin === 'ai';
          const note = el('div', 'os-cc-anno-note' + (annIsAi ? ' os-cc-anno-note-ai' : ''));
          note.setAttribute('data-annotation-rule', ann.ruleVersion);
          note.setAttribute('data-annotation-confidence', ann.confidence);
          note.setAttribute('data-annotation-source', ann.sourceLabel);
          note.setAttribute('data-annotation-origin', annIsAi ? 'ai' : 'local');
          const noteHead = el('div', 'os-cc-anno-note-head');
          noteHead.appendChild(el('span', 'os-cc-anno-badge', annIsAi ? 'AI 解读' : '中文解读'));
          noteHead.appendChild(el('span', 'os-cc-anno-rule', ann.sourceLabel));
          noteHead.appendChild(el('span', 'os-cc-anno-ai-hint', annIsAi ? '仅静态证据 · 未运行' : '规则生成 · 非 AI'));
          note.appendChild(noteHead);
          note.appendChild(el('div', 'os-cc-anno-title', ann.titleZh));
          note.appendChild(el('div', 'os-cc-anno-basis', ann.evidenceSummary));
          body.appendChild(note);
        }
      }

      const actions = el('div', 'os-cc-node-actions');
      if (details) {
        const stepsBtn = makeButton('os-cc-btn os-cc-btn-primary os-cc-steps-enter', '');
        stepsBtn.setAttribute('data-action', 'enter-steps');
        stepsBtn.appendChild(el('span', '', '展开步骤'));
        stepsBtn.appendChild(el('span', 'os-cc-btn-count', details.steps.length + ' 步'));
        actions.appendChild(stepsBtn);
      }
      if (node.path && state.currentFile !== node.path) {
        const backAnchor = makeButton('os-cc-btn', '回到锚点文件');
        backAnchor.setAttribute('data-action', 'back-to-anchor');
        actions.appendChild(backAnchor);
      }
      if (actions.childNodes.length) body.appendChild(actions);

      if (versionMismatch) {
        const warn = el('div', 'os-cc-warning-strip',
          '版本不一致：snapshot.versionId=' + snapVersion + '，graph.versionId=' + graphVersion +
          '。已停用源码反向定位和锚点高亮，避免跳错版本。');
        body.appendChild(warn);
      } else if (!node.anchorInfo.ok) {
        const warn = el('div', 'os-cc-warning-strip',
          '锚点无效：' + node.anchorInfo.reason + '。已停用该节点的源码高亮。');
        body.appendChild(warn);
      }

      const fileBar = el('div', 'os-cc-file-bar');
      const currentLines = state.currentFile ? getLines(state.currentFile) : null;
      const fileMeta = el('span', 'os-cc-file-meta');
      fileMeta.textContent = state.currentFile
        ? state.currentFile + (currentLines ? ' · ' + currentLines.length + ' 行' : ' · 无离线源码')
        : '未选择文件';
      fileBar.appendChild(fileMeta);
      if (node.path && state.currentFile === node.path && node.anchorInfo.ok && !versionMismatch) {
        fileBar.appendChild(el('span', 'os-cc-anchor-chip', '锚点 ' + formatSpan(node.anchorInfo)));
      }
      if (node.path && state.currentFile !== node.path) {
        fileBar.appendChild(el('span', 'os-cc-file-mismatch',
          '所选节点锚定在 ' + node.path + ' · ' + (node.anchorInfo.ok ? formatSpan(node.anchorInfo) : '锚点无效')));
      }
      body.appendChild(fileBar);

      if (!state.currentFile || !currentLines) {
        const missing = el('div', 'os-cc-code-empty');
        missing.appendChild(el('div', 'os-cc-code-empty-title', state.currentFile ? '快照未提供该文件的离线源码' : '没有可展示的源码文件'));
        missing.appendChild(el('div', 'os-cc-code-empty-hint', '运行态只读；源码仅来自 snapshot.sources，不会联网获取或执行。'));
        body.appendChild(missing);
      } else {
        let activeAnchor = null;
        if (!versionMismatch && node.anchorInfo.ok && state.currentFile === node.anchorInfo.path) {
          activeAnchor = node.anchorInfo;
        }
        const candidateIndex = candidateIndexForFile(state.currentFile);
        const codeEl = renderCodeLines(currentLines, candidateIndex, activeAnchor);
        body.appendChild(codeEl);
        if (!versionMismatch) {
          const linkedCount = candidateIndex.linkedCount;
          if (linkedCount) {
            body.appendChild(el('div', 'os-cc-code-hint',
              '带标记的源码行可点击或按 Enter 反向定位节点；多候选会先列出候选。'));
          }
        }
      }
    }

    function renderStepsBody(body, node, detail) {
      const drissionOwner = isDrissionOwner(node);
      const playwrightAsyncOwner = isPlaywrightAsyncFunction(node);
      const staticBanner = el('div', 'os-cc-steps-banner');
      staticBanner.appendChild(el('span', 'os-cc-steps-static', '静态步骤 · 未运行'));
      if (playwrightAsyncOwner) {
        staticBanner.appendChild(el('span', 'os-cc-meta-chip', PLAYWRIGHT_ASYNC_FUNCTION_LABEL));
      }
      staticBanner.appendChild(el('span', 'os-cc-steps-scope', '仅展示 details.steps / details.edges，不执行代码'));
      body.appendChild(staticBanner);

      if (playwrightAsyncOwner) {
        body.appendChild(el('div', 'os-cc-code-hint', PLAYWRIGHT_ASYNC_AWAIT_NOTE));
      }

      const summary = el('div', 'os-cc-steps-summary');
      summary.appendChild(el('span', 'os-cc-meta-chip', '精度 ' + (detail.precision || '未标注')));
      if (detail.entry) summary.appendChild(el('span', 'os-cc-meta-chip', '入口 ' + detail.entry));
      summary.appendChild(el('span', 'os-cc-meta-chip', detail.steps.length + ' 步'));
      summary.appendChild(el('span', 'os-cc-meta-chip', detail.edges.length + ' 条关系'));
      if (playwrightAsyncOwner) summary.appendChild(el('span', 'os-cc-meta-chip', 'await 静态语义'));
      body.appendChild(summary);

      if (!detail.steps.length) {
        const empty = el('div', 'os-cc-code-empty');
        empty.appendChild(el('div', 'os-cc-code-empty-title', '该函数没有可展示的静态步骤'));
        empty.appendChild(el('div', 'os-cc-code-empty-hint', 'details 存在，但 steps 为空。'));
        body.appendChild(empty);
      } else {
        const list = el('ol', 'os-cc-steps-list');
        detail.steps.forEach(function (step, idx) {
          const li = el('li', 'os-cc-step os-cc-step-' + safeToken(step.kind));
          li.setAttribute('data-step-id', step.id);
          const top = el('div', 'os-cc-step-top');
          top.appendChild(el('span', 'os-cc-step-num', String(idx + 1).padStart(2, '0')));
          const stepKindLabel = drissionOwner && Object.prototype.hasOwnProperty.call(DRISSION_STEP_KIND_LABELS, step.kind)
            ? DRISSION_STEP_KIND_LABELS[step.kind]
            : (Object.prototype.hasOwnProperty.call(STEP_KIND_LABELS, step.kind)
              ? STEP_KIND_LABELS[step.kind]
              : ('步骤 ' + step.kind));
          top.appendChild(el('span', 'os-cc-step-kind', stepKindLabel));
          top.appendChild(el('code', 'os-cc-step-id', step.id));
          li.appendChild(top);
          const codeText = step.label || step.source || '（空步骤文本）';
          li.appendChild(el('pre', 'os-cc-step-code', codeText));
          const foot = el('div', 'os-cc-step-foot');
          if (step.anchorInfo.ok) {
            foot.appendChild(el('span', 'os-cc-step-anchor', step.anchorInfo.path + ':' + step.anchorInfo.startLine));
          } else {
            foot.appendChild(el('span', 'os-cc-step-anchor os-cc-step-anchor-invalid', '锚点无效 · ' + step.anchorInfo.reason));
          }
          li.appendChild(foot);
          list.appendChild(li);
        });
        body.appendChild(list);
      }

      const edgeSection = el('section', 'os-cc-flow-section');
      const edgeTitle = el('h3', 'os-cc-flow-title', '步骤关系');
      edgeTitle.appendChild(el('span', 'os-cc-flow-count', String(detail.edges.length)));
      edgeSection.appendChild(edgeTitle);
      if (!detail.edges.length) {
        edgeSection.appendChild(el('div', 'os-cc-flow-empty', '没有步骤关系边。'));
      } else {
        const ul = el('ul', 'os-cc-flow-list');
        detail.edges.forEach(function (edge) {
          const li = el('li', 'os-cc-flow-item' + ((!edge.fromKnown || !edge.toKnown) ? ' os-cc-flow-unknown' : ''));
          const fromEl = el('code', 'os-cc-flow-node', edge.fromKnown ? edge.from : ('未知步骤 ' + (edge.from || '?')));
          const labelText = drissionOwner && Object.prototype.hasOwnProperty.call(DRISSION_FLOW_EDGE_LABELS, edge.kind)
            ? DRISSION_FLOW_EDGE_LABELS[edge.kind]
            : (Object.prototype.hasOwnProperty.call(FLOW_EDGE_LABELS, edge.kind)
              ? FLOW_EDGE_LABELS[edge.kind]
              : ('未知流转 · ' + (edge.kind || '未标注')));
          const kindEl = el('span', 'os-cc-flow-kind', '— ' + labelText + ' →');
          const flowTip = drissionOwner && Object.prototype.hasOwnProperty.call(DRISSION_FLOW_EDGE_TIPS, edge.kind)
            ? DRISSION_FLOW_EDGE_TIPS[edge.kind]
            : (Object.prototype.hasOwnProperty.call(FLOW_EDGE_TIPS, edge.kind)
              ? FLOW_EDGE_TIPS[edge.kind]
              : '');
          if (flowTip) kindEl.title = flowTip;
          const toEl = el('code', 'os-cc-flow-node', edge.toKnown ? edge.to : ('未知步骤 ' + (edge.to || '?')));
          if (!edge.fromKnown || !edge.toKnown) {
            fromEl.classList.add('os-cc-step-unknown');
            toEl.classList.add('os-cc-step-unknown');
          }
          li.appendChild(fromEl);
          li.appendChild(kindEl);
          li.appendChild(toEl);
          ul.appendChild(li);
        });
        edgeSection.appendChild(ul);
      }
      body.appendChild(edgeSection);

      if (detail.diagnostics.length) {
        const diag = el('div', 'os-cc-step-diagnostics');
        diag.appendChild(el('div', 'os-cc-step-diagnostics-title', '静态诊断'));
        detail.diagnostics.forEach(function (message) {
          diag.appendChild(el('div', 'os-cc-step-diagnostics-item', message));
        });
        body.appendChild(diag);
      }
    }

    function renderInspector(opts) {
      opts = opts || {};
      if (state.destroyed) return;
      const node = state.selectedKey ? byKey.get(state.selectedKey) : null;
      if (!state.inspectorOpen || !state.currentFile || !getLines(state.currentFile)) codeMemo = null;
      clearEl(inspector);

      const head = el('div', 'os-cc-inspector-head');
      const headText = el('div', 'os-cc-inspector-headtext');
      const isSteps = !!(node && state.inspectorMode === 'steps' && detailsFor(node));
      headText.appendChild(el('div', 'os-cc-eyebrow', isSteps ? '静态步骤 · 未运行' : '源码检查'));
      const titleEl = el('h2', 'os-cc-inspector-title', node ? viewOf(node).searchName : '未选择节点');
      titleEl.tabIndex = -1;
      headText.appendChild(titleEl);
      head.appendChild(headText);
      const closeBtn = makeButton('os-cc-icon-btn os-cc-inspector-close', '×', '关闭源码检查');
      closeBtn.setAttribute('data-action', 'close-inspector');
      head.appendChild(closeBtn);
      inspector.appendChild(head);

      if (!node) {
        codeMemo = null;
        const empty = el('div', 'os-cc-inspector-empty');
        empty.appendChild(el('div', 'os-cc-empty-title', '暂无可检查的节点'));
        empty.appendChild(el('div', 'os-cc-empty-hint', '快照中没有节点，因此没有源码锚点可展示。'));
        inspector.appendChild(empty);
        return;
      }

      const view = viewOf(node);
      const meta = el('div', 'os-cc-inspector-meta');
      meta.appendChild(el('span', 'os-cc-meta-chip os-cc-meta-type', view.typeLabel));
      const safeMeta = isSafeSemanticNode(node);
      const certainty = safeMeta || view.rule
        ? safeCertaintyText(node.raw.certainty)
        : certaintyText(node.raw.certainty);
      if (certainty) meta.appendChild(el('span', 'os-cc-meta-chip', '确定性 ' + certainty));
      if (safeMeta) {
        const safeAnchorPath = node.anchorInfo.ok ? managedPath(node.anchorInfo.path) : null;
        if (safeAnchorPath) {
          meta.appendChild(el('span', 'os-cc-meta-chip', safeAnchorPath + ':' + node.anchorInfo.startLine));
        } else {
          meta.appendChild(el('span', 'os-cc-meta-chip os-cc-meta-warn', '锚点无效'));
        }
      } else if (node.anchorInfo.ok) {
        meta.appendChild(el('span', 'os-cc-meta-chip', node.anchorInfo.path + ':' + node.anchorInfo.startLine));
      } else {
        meta.appendChild(el('span', 'os-cc-meta-chip os-cc-meta-warn', '锚点无效'));
      }
      meta.appendChild(el('span', 'os-cc-meta-chip', '邻居 ' + cyNeighborCount(node)));
      const versionChip = el('span', 'os-cc-meta-chip os-cc-meta-version', '版本 ' + versionLabel);
      versionChip.setAttribute('title', '版本 ' + versionLabel);
      meta.appendChild(versionChip);
      inspector.appendChild(meta);

      if (isSteps) {
        codeMemo = null;
        const nav = el('div', 'os-cc-steps-nav');
        const backBtn = makeButton('os-cc-btn os-cc-steps-back', '← 返回源码');
        backBtn.setAttribute('data-action', 'exit-steps');
        nav.appendChild(backBtn);
        nav.appendChild(el('span', 'os-cc-steps-nav-hint', 'Esc 也可返回，保留选中节点与源码位置'));
        inspector.appendChild(nav);

        const body = el('div', 'os-cc-inspector-body os-cc-steps-scroll');
        renderStepsBody(body, node, detailsFor(node));
        inspector.appendChild(body);
        return;
      }

      if (filePaths.length) {
        const tabs = el('div', 'os-cc-file-tabs');
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', '源码文件');
        filePaths.forEach(function (path) {
          const active = path === state.currentFile;
          const tab = makeButton('os-cc-file-tab' + (active ? ' os-cc-file-tab-active' : ''), path);
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-selected', active ? 'true' : 'false');
          tab.setAttribute('data-action', 'select-file');
          tab.setAttribute('data-file-path', path);
          if (!sourceMap.has(path)) tab.classList.add('os-cc-file-tab-missing');
          tabs.appendChild(tab);
        });
        inspector.appendChild(tabs);
      }

      const body = el('div', 'os-cc-inspector-body os-cc-source-scroll');
      renderSourceBody(body, node);
      body.addEventListener('scroll', function () {
        if (state.inspectorMode === 'source') state.sourceScrollTop = body.scrollTop;
      }, { passive: true });
      inspector.appendChild(body);

      const targetScroll = state.sourceScrollTop;
      body.scrollTop = targetScroll;
      if (opts.scrollToAnchor) {
        const activeRow = body.querySelector('.os-cc-code-line-active');
        if (activeRow && typeof activeRow.scrollIntoView === 'function') {
          activeRow.scrollIntoView({ block: 'nearest' });
          state.sourceScrollTop = body.scrollTop;
        }
      } else if (opts.scrollToCandidate) {
        const panel = body.querySelector('.os-cc-candidate-panel');
        if (panel && typeof panel.scrollIntoView === 'function') {
          panel.scrollIntoView({ block: 'nearest' });
          state.sourceScrollTop = body.scrollTop;
        }
      }
      if (opts.focusInspector) {
        titleEl.focus({ preventScroll: true });
      }
    }

    function countNodesInView(view) {
      if (!view) return 0;
      const right = view.x + view.w;
      const bottom = view.y + view.h;
      let count = 0;
      orderedNodes.forEach(function (node) {
        if (!state.visibleKeys.has(node.key)) return;
        const b = node.box;
        if (b.right > view.x && b.left < right && b.bottom > view.y && b.top < bottom) count += 1;
      });
      return count;
    }

    function renderChrome() {
      if (state.destroyed) return;
      const totalNodes = orderedNodes.length;
      const visibleNodes = state.visibleKeys.size;
      const visibleEdges = edges.filter(function (edge) {
        return state.visibleKeys.has(edge.from.key) && state.visibleKeys.has(edge.to.key);
      }).length;

      if (totalNodes === 0) {
        stageCountEl.textContent = '0 节点 · 0 关系';
      } else if (focusMode) {
        stageCountEl.textContent = '全图 ' + totalNodes + ' 节点 · 当前显示 ' + visibleNodes + ' 节点 · ' + visibleEdges + ' 关系';
      } else if (state.readableFocusActive) {
        const modeText = state.viewMode === 'overview' ? '全图总览'
          : (state.viewMode === 'focus' ? '主链聚焦（全图均保留）' : '全图均保留');
        stageCountEl.textContent = totalNodes + ' 节点 · ' + visibleEdges + ' 关系 · ' + modeText;
      } else {
        stageCountEl.textContent = totalNodes + ' 节点 · ' + visibleEdges + ' 关系';
      }
      engineEl.textContent = cy ? 'Cytoscape headless · 布局 / 邻居索引' : '内置布局 · 无 Cytoscape';

      stageInfo.hidden = totalNodes === 0;
      emptyEl.hidden = totalNodes !== 0;
      const limitTexts = [];
      if (hasPlaywrightLimit) limitTexts.push(PLAYWRIGHT_LIMIT_TEXT);
      if (hasPlaywrightAsyncLimit) limitTexts.push(PLAYWRIGHT_ASYNC_LIMIT_TEXT);
      if (hasDrissionLimit) limitTexts.push(DRISSION_LIMIT_TEXT);
      const limitEmpty = limitTexts.length > 0 && totalNodes === 0;
      emptyTitle.textContent = limitEmpty ? limitTexts.join(' ') : '暂无可展示的代码流程';
      if (limitEmpty) {
        if (hasDrissionLimit) {
          emptyHint.textContent = '超过上限的流程已整段省略，未展示部分结果；画面保持只读，不会执行代码或联网。';
        } else if (hasPlaywrightAsyncLimit) {
          emptyHint.textContent = 'Playwright 同步与异步流程已整段省略，未加入部分结果；画面保持只读，不会执行代码或联网。';
        } else {
          emptyHint.textContent = '旧图没有可展示的节点；画面保持只读，不会执行代码或联网。';
        }
      } else {
        emptyHint.textContent = '快照 graph.nodes 中没有节点。画面保持只读，不会发起网络请求或执行代码。';
      }
      focusBar.hidden = !(focusMode || state.readableFocusActive);
      mainFocusBtn.hidden = true;
      focusResetBtn.hidden = true;
      if (focusMode) {
        const rootNode = byKey.get(state.focusRootKey) || defaultFocusRoot;
        focusTextEl.textContent = '大图聚焦 · 当前显示 ' + visibleNodes + ' / 全图 ' + totalNodes +
          ' 节点 · 邻域根：' + (rootNode ? viewOf(rootNode).searchName : '无') +
          (state.focusTruncated ? ' · 邻域较大，仅显示前 ' + MAX_FOCUS_NODES + ' 个' : '');
        focusResetBtn.hidden = !defaultFocusRoot || state.focusRootKey === defaultFocusRoot.key;
      } else if (state.readableFocusActive) {
        const inView = countNodesInView(state.view);
        if (state.viewMode === 'overview') {
          focusTextEl.textContent = '全图总览 · 全图 ' + totalNodes + ' 节点 / ' + visibleEdges +
            ' 关系全部显示 · 总览字号较小，居中当前或选中搜索恢复阅读字号';
        } else if (state.viewMode === 'focus') {
          focusTextEl.textContent = '主链聚焦 · 视野内 ' + inView + ' / 全图 ' + totalNodes + ' 节点 · ' +
            visibleEdges + ' 关系全部保留 · 适配画布看全貌';
        } else {
          focusTextEl.textContent = '局部查看 · 视野内 ' + inView + ' / 全图 ' + totalNodes + ' 节点 · ' +
            visibleEdges + ' 关系全部保留 · 适配画布看全貌';
        }
        mainFocusBtn.hidden = state.viewMode === 'focus';
      }

      legendEl.hidden = totalNodes === 0;
      toolsEl.hidden = totalNodes === 0;
      zoomOutBtn.disabled = totalNodes === 0;
      zoomInBtn.disabled = totalNodes === 0;
      fitBtn.disabled = totalNodes === 0;
      centerBtn.disabled = totalNodes === 0;

      root.classList.toggle('os-cc-inspector-closed', !state.inspectorOpen);
      inspector.hidden = !state.inspectorOpen;
      inspectorToggle.setAttribute('aria-expanded', state.inspectorOpen ? 'true' : 'false');
      inspectorToggle.classList.toggle('os-cc-inspector-toggle-active', state.inspectorOpen);

      noticeWrap.hidden = notices.length === 0;
      if (notices.length) {
        noticeBtn.textContent = '数据提示 ' + notices.length;
        noticeBtn.setAttribute('aria-expanded', state.noticeOpen ? 'true' : 'false');
        noticePanel.hidden = !state.noticeOpen;
      }
      syncAnnotationToggle();
      updateCyAttributes();
    }

    function searchableNodes() {
      if (root._searchIndex) return root._searchIndex;
      const list = orderedNodes.map(function (node) {
        const view = viewOf(node);
        const ann = annotationFor(node);
        const annTitle = ann ? ann.titleZh : '';
        if (semanticNodeMeta(node.kind) || node.kind === 'browser_script') {
          // 新语义种类只索引固定标签、安全的公开 API 标识与受管路径/行号。
          const safeParts = [
            node.kind, view.typeLabel, view.searchName, view.kicker,
            view.semanticNote, view.line1, view.line2, managedPath(node.path) || '',
            view.apiId || '', view.rule || '', annTitle
          ];
          return { node: node, haystack: safeParts.join(' ').toLowerCase() };
        }
        if (view.rule) {
          // playwright_sync 普通函数同样只用固定语义、函数名、来源规则与受管路径。
          const safeFnParts = [
            node.kind, view.typeLabel, view.searchName, view.kicker, view.semanticNote,
            view.line1, view.line2, managedPath(node.path) || '', view.rule, annTitle
          ];
          return { node: node, haystack: safeFnParts.join(' ').toLowerCase() };
        }
        const raw = node.raw;
        const req = node.category === 'request' ? getRequestInfo(node) : null;
        const parts = [
          node.id, node.kind, view.typeLabel, view.searchName, view.kicker,
          view.line1, str(raw.title), str(raw.name), str(raw.qualname), str(raw.symbol),
          node.path, str(raw.api), str(raw.container), str(raw.expression),
          Array.isArray(raw.roles) ? raw.roles.join(' ') : '',
          req ? req.urlText : '', req ? req.callbackExpression : '', annTitle
        ];
        return { node: node, haystack: parts.join(' ').toLowerCase() };
      });
      root._searchIndex = list;
      return list;
    }

    function renderSearchResults() {
      if (state.destroyed) return;
      clearEl(searchResultsEl);
      searchInput.setAttribute('aria-expanded', state.searchOpen ? 'true' : 'false');
      searchResultsEl.hidden = !state.searchOpen;
      if (!state.searchOpen) {
        state.searchResultKeys = [];
        return;
      }
      const query = searchInput.value.trim();
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
      const all = searchableNodes();
      const matched = tokens.length
        ? all.filter(function (item) {
          return tokens.every(function (token) { return item.haystack.indexOf(token) !== -1; });
        }).map(function (item) { return item.node; })
        : orderedNodes.slice();
      const limit = 12;
      const results = matched.slice(0, limit);
      state.searchResultKeys = results.map(function (node) { return node.key; });
      if (state.searchActive >= results.length) state.searchActive = 0;
      if (state.searchActive < 0) state.searchActive = Math.max(0, results.length - 1);

      if (!results.length) {
        searchResultsEl.appendChild(el('div', 'os-cc-search-empty',
          query ? '没有匹配“' + query + '”的节点' : '没有可搜索的节点'));
        return;
      }

      results.forEach(function (node, idx) {
        const view = viewOf(node);
        const option = makeButton('os-cc-search-option' + (idx === state.searchActive ? ' os-cc-search-option-active' : ''));
        option.setAttribute('data-search-index', String(idx));
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', idx === state.searchActive ? 'true' : 'false');
        const main = el('span', 'os-cc-search-option-main',
          annotationDisplayActive() && annotationFor(node) ? annotationFor(node).titleZh : view.searchName);
        const safeOption = isSafeSemanticNode(node) || view.rule;
        let optionAnchor = '';
        if (safeOption) {
          const safePath = node.anchorInfo.ok ? managedPath(node.anchorInfo.path) : null;
          optionAnchor = safePath ? safePath + ':' + node.anchorInfo.startLine : '路径未知 · 锚点无效';
        } else {
          optionAnchor = node.anchorInfo.ok ? node.anchorInfo.path + ':' + node.anchorInfo.startLine : (node.path || '路径未知') + ' · 锚点无效';
        }
        const annTitleForOption = annotationDisplayActive() && annotationFor(node) ? annotationFor(node).titleZh : '';
        const meta = el('span', 'os-cc-search-option-meta',
          (annTitleForOption ? view.searchName + ' · ' : '') + view.typeLabel + ' · ' + optionAnchor);
        const left = el('span', 'os-cc-search-option-left');
        left.appendChild(main);
        left.appendChild(meta);
        option.appendChild(left);
        if (focusMode && !state.visibleKeys.has(node.key)) {
          option.appendChild(el('span', 'os-cc-search-hidden-chip', '未绘制'));
        }
        if (state.selectedKey === node.key) {
          option.appendChild(el('span', 'os-cc-search-current-chip', '当前'));
        }
        option.title = (annTitleForOption ? '中文解读：' + annTitleForOption + ' · 原名：' : '') +
          view.title + ' · ' + (view.line1 || '');
        searchResultsEl.appendChild(option);
      });

      if (matched.length > results.length) {
        searchResultsEl.appendChild(el('div', 'os-cc-search-more',
          '共 ' + matched.length + ' 个匹配，显示前 ' + results.length + ' 个；继续输入可缩小范围'));
      }
      const activeEl = searchResultsEl.querySelector('.os-cc-search-option-active');
      if (activeEl && typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({ block: 'nearest' });
      }
    }

    function openSearch() {
      cancelLocateMotion();
      state.searchOpen = true;
      searchInput.focus();
      if (typeof searchInput.select === 'function') searchInput.select();
      renderSearchResults();
    }

    function closeSearch() {
      cancelLocateMotion();
      state.searchOpen = false;
      renderSearchResults();
    }

    function selectSearchResult(index) {
      const key = state.searchResultKeys[index];
      if (!key) return;
      const node = byKey.get(key);
      if (!node) return;
      state.searchOpen = false;
      searchInput.value = '';
      renderSearchResults();
      if (typeof searchInput.blur === 'function') searchInput.blur();
      selectNode(key, { center: true, fromSearch: true, refocus: focusMode, openInspector: true, scrollToAnchor: true });
    }

    function selectNode(key, opts) {
      opts = opts || {};
      const node = byKey.get(key);
      if (!node) return;
      cancelLocateMotion();
      const same = state.selectedKey === key;
      state.selectedKey = key;
      if (node.path && state.currentFile !== node.path) {
        state.currentFile = node.path;
        candidateIndexMemo = null;
      }

      if (state.inspectorMode === 'steps' && !detailsFor(node)) state.inspectorMode = 'source';
      state.openCandidateLine = null;
      state.sourceScrollTop = 0;

      const needsRebuild = focusMode && (opts.refocus === true || !state.visibleKeys.has(key));
      if (needsRebuild) {
        state.focusRootKey = node.key;
        if (opts.openInspector !== false) state.inspectorOpen = true;
        renderCanvas(true);
        renderInspector({ scrollToAnchor: opts.scrollToAnchor !== false, focusInspector: !!opts.focusInspector });
        renderChrome();
        if (opts.fromSearch) showLocateHint(key);
      } else {
        if (!same) updateNodeSelection(key);
        if (opts.center) {
          if (opts.fromSearch) locateWithMotion(key, node.box);
          else centerOnBox(node.box);
        }
        if (opts.openInspector !== false) state.inspectorOpen = true;
        renderInspector({ scrollToAnchor: opts.scrollToAnchor !== false, focusInspector: !!opts.focusInspector });
        renderChrome();
      }
      srLive.textContent = '已选中 ' + viewOf(node).typeLabel + ' ' + viewOf(node).searchName;
    }

    function updateNodeSelection(newKey) {
      const nodeEls = svg.querySelectorAll('.os-cc-node');
      for (let i = 0; i < nodeEls.length; i += 1) {
        const elNode = nodeEls[i];
        const selected = elNode.getAttribute('data-node-key') === newKey;
        elNode.classList.toggle('os-cc-node-selected', selected);
        elNode.setAttribute('aria-pressed', selected ? 'true' : 'false');
      }
    }

    function setInspectorOpen(open) {
      state.inspectorOpen = !!open;
      if (!state.inspectorOpen) codeMemo = null;
      if (state.inspectorOpen) renderInspector({});
      renderChrome();
      if (!state.inspectorOpen && typeof inspectorToggle.focus === 'function') {
        inspectorToggle.focus({ preventScroll: true });
      }
    }

    function selectFile(path) {
      if (filePaths.indexOf(path) === -1) return;
      if (state.currentFile !== path) candidateIndexMemo = null;
      state.currentFile = path;
      state.openCandidateLine = null;
      state.sourceScrollTop = 0;
      renderInspector({});
    }

    function enterSteps() {
      const node = state.selectedKey ? byKey.get(state.selectedKey) : null;
      if (!node || !detailsFor(node)) return;
      const scrollEl = inspector.querySelector('.os-cc-source-scroll');
      if (scrollEl) state.sourceScrollTop = scrollEl.scrollTop;
      state.openCandidateLine = null;
      state.inspectorMode = 'steps';
      state.inspectorOpen = true;
      renderInspector({});
      renderChrome();
      const backBtn = inspector.querySelector('.os-cc-steps-back');
      if (backBtn && typeof backBtn.focus === 'function') backBtn.focus({ preventScroll: true });
    }

    function exitSteps(restoreFocus) {
      if (state.inspectorMode !== 'steps') return;
      state.inspectorMode = 'source';
      renderInspector({});
      renderChrome();
      if (restoreFocus) {
        const backTarget = inspector.querySelector('.os-cc-steps-enter') ||
          inspector.querySelector('.os-cc-inspector-title');
        if (backTarget && typeof backTarget.focus === 'function') backTarget.focus({ preventScroll: true });
      }
    }

    function handleLineAction(lineNo) {
      if (versionMismatch || !Number.isFinite(lineNo)) return;
      const candidates = candidateIndexForFile(state.currentFile).get(lineNo) || [];
      if (!candidates.length) return;
      if (candidates.length === 1) {
        selectNode(candidates[0].key, { center: true, scrollToAnchor: false, focusInspector: true });
        return;
      }
      const scrollEl = inspector.querySelector('.os-cc-source-scroll');
      if (scrollEl) state.sourceScrollTop = scrollEl.scrollTop;
      state.openCandidateLine = state.openCandidateLine === lineNo ? null : lineNo;
      renderInspector({ scrollToCandidate: state.openCandidateLine === lineNo });
    }

    function chooseCandidate(key) {
      if (!key) return;
      selectNode(key, { center: true, scrollToAnchor: false, focusInspector: true });
    }

    function resetFocusToRoot() {
      if (!defaultFocusRoot) return;
      selectNode(defaultFocusRoot.key, { center: false, refocus: focusMode, scrollToAnchor: true, openInspector: true });
    }

    function fillNoticePanel() {
      clearEl(noticePanel);
      notices.forEach(function (notice) {
        const row = el('div', 'os-cc-notice-item os-cc-notice-' + safeToken(notice.tone));
        row.appendChild(el('span', 'os-cc-notice-mark', ''));
        row.appendChild(el('span', 'os-cc-notice-text', notice.text));
        noticePanel.appendChild(row);
      });
    }

    function handleRootClick(ev) {
      if (state.destroyed) return;
      const target = ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
      if (!target) return;

      const candidateEl = target.closest('.os-cc-candidate');
      if (candidateEl && root.contains(candidateEl)) {
        chooseCandidate(candidateEl.getAttribute('data-node-key'));
        return;
      }

      const searchOption = target.closest('.os-cc-search-option');
      if (searchOption && searchResultsEl.contains(searchOption)) {
        selectSearchResult(Number(searchOption.getAttribute('data-search-index')));
        return;
      }

      const nodeEl = target.closest('.os-cc-node');
      if (nodeEl && svg.contains(nodeEl)) {
        selectNode(nodeEl.getAttribute('data-node-key'), { center: false });
        return;
      }

      const lineRow = target.closest('.os-cc-code-line');
      if (lineRow && inspector.contains(lineRow)) {
        handleLineAction(Number(lineRow.getAttribute('data-line')));
        return;
      }

      const actionEl = target.closest('[data-action]');
      if (!actionEl || !root.contains(actionEl) || actionEl.disabled) return;
      const action = actionEl.getAttribute('data-action');
      if (action === 'toggle-annotation') {
        if (annotationsEnabled) {
          state.annotationMode = state.annotationMode === 'original' ? 'zh' : 'original';
          root._searchIndex = null;
          syncAnnotationToggle();
          renderCanvas(false);
          renderInspector({});
          if (state.searchOpen) renderSearchResults();
        }
      } else if (action === 'toggle-inspector') {
        setInspectorOpen(!state.inspectorOpen);
      } else if (action === 'close-inspector') {
        setInspectorOpen(false);
      } else if (action === 'zoom-in') {
        zoomAt(0.82);
      } else if (action === 'zoom-out') {
        zoomAt(1.22);
      } else if (action === 'fit') {
        fitCanvas();
      } else if (action === 'main-focus') {
        focusMainChain();
      } else if (action === 'center') {
        const selected = state.selectedKey ? byKey.get(state.selectedKey) : null;
        if (selected) centerOnBox(selected.box);
        else if (state.view) centerOnBox({
          cx: state.fitView.x + state.fitView.w / 2,
          cy: state.fitView.y + state.fitView.h / 2
        });
      } else if (action === 'notice-toggle') {
        state.noticeOpen = !state.noticeOpen;
        renderChrome();
      } else if (action === 'root-focus') {
        resetFocusToRoot();
      } else if (action === 'select-file') {
        selectFile(actionEl.getAttribute('data-file-path'));
      } else if (action === 'back-to-anchor') {
        const selected = state.selectedKey ? byKey.get(state.selectedKey) : null;
        if (selected && selected.path) selectFile(selected.path);
      } else if (action === 'enter-steps') {
        enterSteps();
      } else if (action === 'exit-steps') {
        exitSteps(true);
      }
    }

    function handleRootKeydown(ev) {
      if (state.destroyed) return;
      const target = ev.target;
      if (!target || typeof target.closest !== 'function') return;
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      if (isEditableElement(target)) return;
      const nodeEl = target.closest('.os-cc-node');
      if (nodeEl && svg.contains(nodeEl)) {
        ev.preventDefault();
        selectNode(nodeEl.getAttribute('data-node-key'), { center: false });
        return;
      }
      const lineRow = target.closest('.os-cc-code-line');
      if (lineRow && inspector.contains(lineRow)) {
        ev.preventDefault();
        handleLineAction(Number(lineRow.getAttribute('data-line')));
      }
    }

    function handleSearchKeydown(ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        if (!state.searchOpen) {
          state.searchOpen = true;
          renderSearchResults();
        }
        const count = state.searchResultKeys.length;
        if (count) {
          ev.preventDefault();
          state.searchActive = (state.searchActive + (ev.key === 'ArrowDown' ? 1 : -1) + count) % count;
          renderSearchResults();
        }
      } else if (ev.key === 'Enter') {
        if (state.searchOpen) {
          ev.preventDefault();
          if (state.searchResultKeys.length) selectSearchResult(state.searchActive);
        }
      }
    }

    function handleDocumentKeydown(ev) {
      if (state.destroyed) return;
      const active = document.activeElement;
      const inside = root.contains(active);
      const outsideAny = !active || active === document.body || active === document.documentElement;
      if (!inside && !outsideAny) return;

      if (ev.key === 'Escape') {
        cancelLocateMotion();
        if (state.openCandidateLine !== null) {
          ev.preventDefault();
          const lineNo = state.openCandidateLine;
          state.openCandidateLine = null;
          renderInspector({});
          const row = inspector.querySelector('.os-cc-code-line[data-line="' + lineNo + '"]');
          if (row && typeof row.focus === 'function') row.focus({ preventScroll: true });
          return;
        }
        if (state.noticeOpen) {
          state.noticeOpen = false;
          renderChrome();
          return;
        }
        if (state.searchOpen) {
          ev.preventDefault();
          closeSearch();
          return;
        }
        if (state.inspectorMode === 'steps') {
          ev.preventDefault();
          exitSteps(true);
          return;
        }
        if (active === searchInput) {
          searchInput.blur();
          return;
        }
        if (state.compact && state.inspectorOpen) {
          ev.preventDefault();
          setInspectorOpen(false);
        }
        return;
      }

      if (ev.key === '/' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        if (isEditableElement(active)) return;
        ev.preventDefault();
        openSearch();
      }
    }

    function handleDocumentPointerDown(ev) {
      if (state.destroyed) return;
      const target = ev.target;
      if (state.searchOpen && target && !searchWrap.contains(target)) closeSearch();
      if (state.noticeOpen && target && !noticeWrap.contains(target)) {
        state.noticeOpen = false;
        renderChrome();
      }
    }

    function clientToSvg(clientX, clientY) {
      const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
      if (!ctm) return { x: 0, y: 0 };
      const pt = svg.createSVGPoint();
      pt.x = clientX;
      pt.y = clientY;
      const transformed = pt.matrixTransform(ctm.inverse());
      return { x: transformed.x, y: transformed.y };
    }

    function handleWheel(ev) {
      if (state.destroyed || !orderedNodes.length) return;
      ev.preventDefault();
      const factor = Math.exp(clamp(ev.deltaY, -240, 240) * 0.0014);
      zoomAt(factor, clientToSvg(ev.clientX, ev.clientY));
    }

    function handlePointerDown(ev) {
      if (state.destroyed || !orderedNodes.length) return;
      if (ev.button !== undefined && ev.button !== 0) return;
      cancelLocateMotion();
      const target = ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
      if (target && target.closest('.os-cc-node')) return;
      if (!state.view) return;
      state.pan = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        view: { x: state.view.x, y: state.view.y, w: state.view.w, h: state.view.h },
        moved: false
      };
      try { svg.setPointerCapture(ev.pointerId); } catch (ignore) { /* noop */ }
    }

    function handlePointerMove(ev) {
      const pan = state.pan;
      if (!pan || ev.pointerId !== pan.pointerId) return;
      const dx = ev.clientX - pan.startX;
      const dy = ev.clientY - pan.startY;
      if (!pan.moved && Math.abs(dx) + Math.abs(dy) > 3) {
        pan.moved = true;
        svg.classList.add('os-cc-canvas-dragging');
      }
      if (!pan.moved) return;
      const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
      if (!ctm || !ctm.a || !ctm.d) return;
      state.view = {
        x: pan.view.x - dx / ctm.a,
        y: pan.view.y - dy / ctm.d,
        w: pan.view.w,
        h: pan.view.h
      };
      applyViewBox();
      markFreeView();
    }

    function handleDoubleClick(ev) {
      if (state.destroyed) return;
      cancelLocateMotion();
      const target = ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
      if (!target) return;
      const nodeEl = target.closest('.os-cc-node');
      if (nodeEl && svg.contains(nodeEl)) {
        const node = byKey.get(nodeEl.getAttribute('data-node-key'));
        if (node) centerOnBox(node.box);
      }
    }

    function endPan(ev) {
      const pan = state.pan;
      if (!pan || (ev && ev.pointerId !== pan.pointerId)) return;
      state.pan = null;
      svg.classList.remove('os-cc-canvas-dragging');
      if (ev && typeof svg.releasePointerCapture === 'function') {
        try { svg.releasePointerCapture(ev.pointerId); } catch (ignore) { /* noop */ }
      }
    }

    function handleMqChange(ev) {
      cancelLocateMotion();
      state.compact = !!ev.matches;
    }

    function handleSearchFocus() {
      cancelLocateMotion();
      state.searchOpen = true;
      state.searchActive = 0;
      renderSearchResults();
    }

    function handleSearchInput() {
      cancelLocateMotion();
      state.searchOpen = true;
      state.searchActive = 0;
      renderSearchResults();
    }

    function handleVisibilityChange() {
      if (state.destroyed) return;
      if (document.hidden === true || document.visibilityState === 'hidden') cancelLocateMotion();
    }

    function handleWindowBlur() {
      if (state.destroyed) return;
      cancelLocateMotion();
    }

    function handleReducedMotionChange(ev) {
      if (state.destroyed) return;
      const reduced = ev && typeof ev.matches === 'boolean' ? ev.matches : prefersReducedMotion();
      if (!reduced) return;
      clearLocateHint();
      if (!cameraMotion) return;
      const motion = cameraMotion;
      cameraMotion = null;
      stopCameraRaf(motion);
      finishCenterTarget(motion.target);
    }

    root.addEventListener('click', handleRootClick);
    root.addEventListener('keydown', handleRootKeydown);
    searchInput.addEventListener('focus', handleSearchFocus);
    searchInput.addEventListener('input', handleSearchInput);
    searchInput.addEventListener('keydown', handleSearchKeydown);
    svg.addEventListener('wheel', handleWheel, { passive: false });
    svg.addEventListener('pointerdown', handlePointerDown);
    svg.addEventListener('pointermove', handlePointerMove);
    svg.addEventListener('pointerup', endPan);
    svg.addEventListener('pointercancel', endPan);
    svg.addEventListener('dblclick', handleDoubleClick);
    document.addEventListener('keydown', handleDocumentKeydown);
    document.addEventListener('pointerdown', handleDocumentPointerDown, true);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleWindowBlur);
    if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', handleMqChange);
    if (reducedMotionMq) {
      if (typeof reducedMotionMq.addEventListener === 'function') {
        reducedMotionMq.addEventListener('change', handleReducedMotionChange);
      } else if (typeof reducedMotionMq.addListener === 'function') {
        reducedMotionMq.addListener(handleReducedMotionChange);
      }
    }

    // Initial paint.
    while (root.firstChild) root.removeChild(root.firstChild);
    root.appendChild(topbar);
    root.appendChild(mainEl);
    fillNoticePanel();
    renderCanvas(true);
    renderInspector({});
    renderSearchResults();
    renderChrome();
    if (typeof ResizeObserver === 'function') {
      stageResizeObserver = new ResizeObserver(function () {
        if (state.destroyed) return;
        const stageNow = stageSize();
        const key = stageNow.w + 'x' + stageNow.h;
        if (key === state.lastStageKey) return;
        state.lastStageKey = key;
        cancelLocateMotion();
        syncReadableFocusToStage();
      });
      stageResizeObserver.observe(stageEl);
    }

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      candidateIndexMemo = null;
      codeMemo = null;
      cancelLocateMotion();
      state.pan = null;
      root.removeEventListener('click', handleRootClick);
      root.removeEventListener('keydown', handleRootKeydown);
      searchInput.removeEventListener('focus', handleSearchFocus);
      searchInput.removeEventListener('input', handleSearchInput);
      searchInput.removeEventListener('keydown', handleSearchKeydown);
      svg.removeEventListener('wheel', handleWheel);
      svg.removeEventListener('pointerdown', handlePointerDown);
      svg.removeEventListener('pointermove', handlePointerMove);
      svg.removeEventListener('pointerup', endPan);
      svg.removeEventListener('pointercancel', endPan);
      svg.removeEventListener('dblclick', handleDoubleClick);
      document.removeEventListener('keydown', handleDocumentKeydown);
      document.removeEventListener('pointerdown', handleDocumentPointerDown, true);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleWindowBlur);
      if (mq && typeof mq.removeEventListener === 'function') mq.removeEventListener('change', handleMqChange);
      if (reducedMotionMq) {
        if (typeof reducedMotionMq.removeEventListener === 'function') {
          reducedMotionMq.removeEventListener('change', handleReducedMotionChange);
        } else if (typeof reducedMotionMq.removeListener === 'function') {
          reducedMotionMq.removeListener(handleReducedMotionChange);
        }
      }
      if (stageResizeObserver) { stageResizeObserver.disconnect(); stageResizeObserver = null; }
      if (cy && typeof cy.destroy === 'function') {
        try { cy.destroy(); } catch (ignore) { /* noop */ }
      }
      cy = null;
      if (root.parentNode) root.parentNode.removeChild(root);
    }

    // ANN5: host-initiated AI annotation overlay update without remounting the canvas.
    // Only a strictly validated sidecar can replace the overlay; invalid input leaves the current view untouched.
    function applyAnnotations(sidecar) {
      if (state.destroyed) return false;
      if (!annotationsEnabled) return false;
      let validatedSidecar = null;
      try {
        validatedSidecar = validateAnnotationsSidecar(sidecar, annotationSnapshotVersion, rawNodes);
      } catch (error) {
        return false;
      }
      if (!validatedSidecar || !validatedSidecar.ok) return false;
      annotationOverlay = validatedSidecar.annotations;
      annotationOverlayIsAi = true;
      annotationMemo.clear();
      root._searchIndex = null;
      renderCanvas(false);
      renderInspector({});
      if (state.searchOpen) renderSearchResults();
      renderChrome();
      return true;
    }
    destroy.applyAnnotations = applyAnnotations;

    function presentationScope(scope) {
      if (!isObj(scope)) return null;
      const codeTaskId = own(scope, 'codeTaskId');
      const versionDigest = own(scope, 'versionDigest');
      if (typeof codeTaskId !== 'string' || !codeTaskId) return null;
      if (typeof versionDigest !== 'string' || !versionDigest) return null;
      if (versionMismatch || (!hasSnapVersion && !hasGraphVersion)) return null;
      if (versionDigest !== versionLabel) return null;
      return { codeTaskId: codeTaskId, versionDigest: versionDigest };
    }

    function copyPresentationRect(rect) {
      if (!isObj(rect)) return null;
      return {
        x: own(rect, 'x'),
        y: own(rect, 'y'),
        w: own(rect, 'w'),
        h: own(rect, 'h')
      };
    }

    function validPresentationRect(rect) {
      if (!isObj(rect)) return false;
      const x = own(rect, 'x');
      const y = own(rect, 'y');
      const w = own(rect, 'w');
      const h = own(rect, 'h');
      return typeof x === 'number' && Number.isFinite(x) &&
        typeof y === 'number' && Number.isFinite(y) &&
        typeof w === 'number' && Number.isFinite(w) && w > 0 &&
        typeof h === 'number' && Number.isFinite(h) && h > 0;
    }

    function samePresentationRect(left, right) {
      if (!validPresentationRect(left) || !validPresentationRect(right)) return false;
      const tolerance = 1e-6;
      return Math.abs(left.x - right.x) <= tolerance &&
        Math.abs(left.y - right.y) <= tolerance &&
        Math.abs(left.w - right.w) <= tolerance &&
        Math.abs(left.h - right.h) <= tolerance;
    }

    function presentationViewWithinFit(view, fit) {
      if (!validPresentationRect(view) || !validPresentationRect(fit)) return false;
      const tolerance = 1e-6;
      return view.w >= fit.w / 8 - tolerance && view.w <= fit.w * 3 + tolerance &&
        view.h >= fit.h / 8 - tolerance && view.h <= fit.h * 3 + tolerance;
    }

    function validPresentationViewMode(readableFocusActive, viewMode) {
      if (typeof readableFocusActive !== 'boolean') return false;
      if (!readableFocusActive) return viewMode === null;
      return viewMode === 'focus' || viewMode === 'overview' || viewMode === 'free';
    }

    function currentVisibleKeys() {
      const keys = [];
      state.visibleKeys.forEach(function (key) { keys.push(key); });
      keys.sort();
      return keys;
    }

    function samePresentationVisibleKeys(left, right) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false;
      }
      return true;
    }

    function capturePresentation(scope) {
      if (state.destroyed) return null;
      const declaredScope = presentationScope(scope);
      if (!declaredScope) return null;
      if (!validPresentationRect(state.view) || !validPresentationRect(state.fitView)) return null;
      const stage = stageSize();
      if (!stage || !Number.isFinite(stage.w) || !Number.isFinite(stage.h) || stage.w <= 0 || stage.h <= 0) {
        return null;
      }
      return {
        schemaVersion: 1,
        scope: declaredScope,
        focusMode: !!focusMode,
        cameraStable: !cameraMotion && !state.pan,
        view: copyPresentationRect(state.view),
        viewMode: state.viewMode,
        readableFocusActive: !!state.readableFocusActive,
        focusRootKey: state.focusRootKey,
        fitView: copyPresentationRect(state.fitView),
        visibleKeys: currentVisibleKeys(),
        stage: { w: stage.w, h: stage.h },
        inspectorOpen: !!state.inspectorOpen
      };
    }

    function restorePresentation(presentation, scope) {
      if (state.destroyed) return false;
      const requestedScope = presentationScope(scope);
      if (!requestedScope || !isObj(presentation)) return false;
      if (own(presentation, 'schemaVersion') !== 1) return false;
      const capturedScope = own(presentation, 'scope');
      if (!isObj(capturedScope)) return false;
      if (own(capturedScope, 'codeTaskId') !== requestedScope.codeTaskId ||
        own(capturedScope, 'versionDigest') !== requestedScope.versionDigest) {
        return false;
      }
      const capturedInspectorOpen = own(presentation, 'inspectorOpen');
      if (typeof capturedInspectorOpen !== 'boolean') return false;

      let restored = false;
      if (state.inspectorOpen !== capturedInspectorOpen) {
        const opening = capturedInspectorOpen;
        state.inspectorOpen = capturedInspectorOpen;
        if (!opening) codeMemo = null;
        if (opening) renderInspector({});
        renderChrome();
        restored = true;
      }

      let cameraRestorable = true;
      const capturedFocusMode = own(presentation, 'focusMode');
      const capturedActive = own(presentation, 'readableFocusActive');
      const capturedMode = own(presentation, 'viewMode');
      const capturedRoot = own(presentation, 'focusRootKey');
      const capturedView = copyPresentationRect(own(presentation, 'view'));
      const capturedFit = copyPresentationRect(own(presentation, 'fitView'));
      const capturedVisible = own(presentation, 'visibleKeys');
      const capturedStage = own(presentation, 'stage');
      if (own(presentation, 'cameraStable') !== true || cameraMotion || state.pan) cameraRestorable = false;
      if (capturedFocusMode !== !!focusMode) cameraRestorable = false;
      if (!validPresentationViewMode(capturedActive, capturedMode)) cameraRestorable = false;
      if (capturedActive !== !!state.readableFocusActive) cameraRestorable = false;
      if (typeof capturedRoot !== 'string' && capturedRoot !== null) cameraRestorable = false;
      if (capturedRoot !== state.focusRootKey) cameraRestorable = false;
      if (!validPresentationRect(capturedView) || !validPresentationRect(capturedFit)) cameraRestorable = false;
      if (cameraRestorable && !samePresentationRect(capturedFit, state.fitView)) cameraRestorable = false;
      if (cameraRestorable && !presentationViewWithinFit(capturedView, capturedFit)) cameraRestorable = false;
      if (cameraRestorable && !samePresentationVisibleKeys(capturedVisible, currentVisibleKeys())) {
        cameraRestorable = false;
      }
      const stage = stageSize();
      if (cameraRestorable) {
        if (!isObj(capturedStage)) {
          cameraRestorable = false;
        } else {
          const stageW = own(capturedStage, 'w');
          const stageH = own(capturedStage, 'h');
          if (typeof stageW !== 'number' || !Number.isFinite(stageW) || stageW <= 0 ||
            typeof stageH !== 'number' || !Number.isFinite(stageH) || stageH <= 0 ||
            Math.abs(stageW - stage.w) > 1e-6 || Math.abs(stageH - stage.h) > 1e-6) {
            cameraRestorable = false;
          }
        }
      }

      if (cameraRestorable) {
        state.readableFocusActive = capturedActive;
        state.viewMode = capturedMode;
        setView(capturedView);
        renderCanvas(false);
        restored = true;
      } else if (restored) {
        renderChrome();
      }
      return restored;
    }

    destroy.capturePresentation = capturePresentation;
    destroy.restorePresentation = restorePresentation;

    return destroy;
  }

  window.OpenSilkCodeCanvas = {
    mount: mount
  };
  window.OpenSilkCodeCanvas.localAnnotation = localAnnotation;
  window.OpenSilkCodeCanvas.validateAnnotationsSidecar = validateAnnotationsSidecar;
  window.OpenSilkCodeCanvas.ANNOTATION_RULE_VERSION = ANNOTATION_RULE_VERSION;
  window.OpenSilkCodeCanvas.ANNOTATION_SOURCE_LABEL = ANNOTATION_SOURCE_LABEL;
})();