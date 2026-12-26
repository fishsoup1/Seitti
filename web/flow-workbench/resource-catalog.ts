// The personal library stores these stable categories in SQLite. Keep its labels
// and values independent of the built-in directory's purpose-based navigation.
export const personalResourceCategories = [
  { key: 'crawler', label: '爬虫技术文档' },
  { key: 'opensource', label: '开源技术文档' },
  { key: 'practice', label: '题目挑战网站' },
] as const

export type PersonalResourceCategory = typeof personalResourceCategories[number]['key']

export const catalogCategories = [
  { key: 'framework', label: '采集框架', bookmarkCategory: 'crawler' },
  { key: 'browser', label: '浏览器自动化', bookmarkCategory: 'crawler' },
  { key: 'http', label: 'HTTP 请求', bookmarkCategory: 'opensource' },
  { key: 'parse', label: '页面解析', bookmarkCategory: 'opensource' },
  { key: 'ai', label: 'AI 采集', bookmarkCategory: 'crawler' },
  { key: 'reverse', label: '逆向与反检测', bookmarkCategory: 'opensource' },
  { key: 'miniprogram', label: '小程序逆向', bookmarkCategory: 'opensource' },
  { key: 'debug', label: '网页调试', bookmarkCategory: 'crawler' },
  { key: 'tools', label: '常用工具', bookmarkCategory: 'opensource' },
  { key: 'jobs', label: '任务管理', bookmarkCategory: 'opensource' },
  { key: 'practice', label: '授权练习', bookmarkCategory: 'practice' },
] as const satisfies ReadonlyArray<{ key: string; label: string; bookmarkCategory: PersonalResourceCategory }>

export type CatalogCategory = typeof catalogCategories[number]['key']
export type ResourceEdition = {
  label: string
  url: `https://${string}`
}
export type ResourceGuide = {
  label: string
  kind: 'article' | 'video'
  url: `https://${string}`
}

type ResourceRecord = {
  id: string
  title: string
  category: CatalogCategory
  rating: number
  summary: string
  tags: string
  url: `https://${string}`
  editions?: readonly ResourceEdition[]
  guides?: readonly ResourceGuide[]
}

// One official project or documentation landing page per card. If there is no
// dedicated homepage for the documentation, use the official repository root.
export const curatedResources = [
  {
    id: 'scrapy', title: 'Scrapy', category: 'framework', rating: 5.0,
    summary: 'Python 爬虫框架，适合编写可重复的列表、分页、详情抓取流程和数据导出。',
    tags: 'Python · Spider · CSS · XPath · 分页 · 导出',
    url: 'https://www.scrapy.org/',
  },
  {
    id: 'scrapy-redis', title: 'scrapy-redis', category: 'framework', rating: 4.0,
    summary: 'Scrapy 分布式扩展，把请求队列和去重集合放进 Redis，让多台爬虫共享任务与断点续爬。',
    tags: 'Python · Scrapy · Redis · 分布式 · 请求队列',
    url: 'https://github.com/rmax/scrapy-redis',
  },
  {
    id: 'crawlee', title: 'Crawlee', category: 'framework', rating: 4.5,
    summary: '提供 JavaScript 与 Python 工具，用请求队列组织 URL、解析公开网页和保存结果。',
    tags: 'JavaScript · TypeScript · Python · 抓取框架 · 请求队列',
    url: 'https://crawlee.dev/',
  },
  {
    id: 'scrapling', title: 'Scrapling', category: 'framework', rating: 4.5,
    summary: 'Python 自适应采集框架，整合 HTTP 抓取、隐身浏览器、并发爬虫与 MCP，页面改版后可自动重定位元素。',
    tags: 'Python · 自适应选择器 · 隐身浏览器 · 并发爬虫 · MCP',
    url: 'https://github.com/D4Vinci/Scrapling',
  },
  {
    id: 'colly', title: 'Colly', category: 'framework', rating: 4.0,
    summary: 'Go 爬虫框架，通过回调处理网页、解析列表，并管理请求频率。',
    tags: 'Go · Golang · 爬虫框架 · 回调 · 频率限制',
    url: 'https://go-colly.org/',
  },
  {
    id: 'feapder', title: 'feapder', category: 'framework', rating: 3.5,
    summary: 'Python 爬虫框架，内置任务调度、断点续爬、分布式与可视化部署，适合工程化采集项目。',
    tags: 'Python · 断点续爬 · 分布式 · 调度',
    url: 'https://feapder.com/',
  },
  {
    id: 'easyspider', title: 'EasySpider', category: 'framework', rating: 4.0,
    summary: '可视化无代码爬虫，通过点选设计采集流程，支持浏览器渲染与批量运行。',
    tags: '无代码 · 可视化 · 浏览器自动化 · 批量',
    url: 'https://github.com/NaiboWang/EasySpider',
  },
  {
    id: 'drissionpage', title: 'DrissionPage', category: 'browser', rating: 4.5,
    summary: '用 Python 操作浏览器，定位元素、切换标签页和读取已渲染页面。官网许可限个人非商业使用。',
    tags: 'Python · DP · Chromium · 浏览器自动化 · 页面定位 · 标签页',
    url: 'https://www.drissionpage.cn/',
  },
  {
    id: 'selenium', title: 'Selenium', category: 'browser', rating: 5.0,
    summary: '跨浏览器自动化项目，提供 WebDriver 和元素定位能力，适合处理需要交互或等待渲染的页面。',
    tags: 'WebDriver · Python · 浏览器自动化 · 动态网页 · 显式等待',
    url: 'https://www.selenium.dev/',
  },
  {
    id: 'playwright', title: 'Playwright', category: 'browser', rating: 5.0,
    summary: '用于现代浏览器的自动化工具，适合通过可读的元素定位和自动等待读取动态页面。',
    tags: 'Python · Node.js · Locator · 动态网页 · CSS · 自动等待',
    url: 'https://playwright.dev/',
  },
  {
    id: 'puppeteer', title: 'Puppeteer', category: 'browser', rating: 4.5,
    summary: '用 JavaScript 控制 Chrome 或 Firefox，读取渲染后的页面并定位元素。',
    tags: 'Node.js · JavaScript · Chrome · Firefox · 页面定位 · 动态网页',
    url: 'https://pptr.dev/',
  },
  {
    id: 'scrapy-playwright', title: 'scrapy-playwright', category: 'browser', rating: 4.0,
    summary: '为 Scrapy 接入 Playwright，只对需要浏览器渲染的页面使用浏览器。',
    tags: 'Python · Scrapy · Playwright · 动态网页 · 渲染',
    url: 'https://scrapy-playwright.readthedocs.io/',
  },
  {
    id: 'seleniumbase', title: 'SeleniumBase', category: 'browser', rating: 4.0,
    summary: '基于 Selenium 的 Python 自动化框架，提供简洁 API、可视化报告与 UC 反检测模式。',
    tags: 'Python · Selenium · 测试框架 · 反检测',
    url: 'https://seleniumbase.com/',
  },
  {
    id: 'camoucat', title: 'Camoucat', category: 'browser', rating: 4.5,
    summary: '开源 Firefox 指纹浏览器，按真实设备分布生成一致身份并由 C++ 层上报，通过 Playwright 驱动，适合反检测采集与 AI Agent。',
    tags: 'Firefox · 指纹浏览器 · Playwright · 反检测 · AI Agent',
    url: 'https://github.com/daijro/camoucat',
  },
  {
    id: 'cloakbrowser', title: 'CloakBrowser', category: 'browser', rating: 4.0,
    summary: '在 Chromium 源码层应用指纹补丁的隐身浏览器，可作为 Playwright 与 Puppeteer 的直接替代，浏览器二进制需许可密钥。',
    tags: 'Chromium · 指纹浏览器 · Playwright · Puppeteer · 反检测',
    url: 'https://github.com/CloakHQ/CloakBrowser',
  },
  {
    id: 'botasaurus', title: 'Botasaurus', category: 'browser', rating: 3.5,
    summary: 'Python 反检测爬虫框架，封装浏览器驱动，内置 Cloudflare 挑战处理、代理、并行任务与桌面界面。',
    tags: 'Python · 反检测 · Cloudflare · 代理 · 并行任务',
    url: 'https://github.com/omkarcloud/botasaurus',
  },
  {
    id: 'chromedp', title: 'chromedp', category: 'browser', rating: 3.5,
    summary: 'Go 语言 Chrome DevTools Protocol 客户端，用原生 CDP 驱动浏览器，适合高并发无头采集。',
    tags: 'Go · CDP · Chrome · 无头浏览器 · 并发',
    url: 'https://github.com/chromedp/chromedp',
  },
  {
    id: 'rod', title: 'Rod', category: 'browser', rating: 3.5,
    summary: 'Go 浏览器自动化库，基于 CDP 提供简洁 API，支持隐身模式、元素等待与页面交互。',
    tags: 'Go · CDP · 浏览器自动化 · 隐身模式',
    url: 'https://go-rod.github.io/',
  },
  {
    id: 'nodriver', title: 'Nodriver', category: 'browser', rating: 4.0,
    summary: 'undetected-chromedriver 的继任项目，直接通过 CDP 驱动 Chromium，提供异步 API 并减少自动化特征。',
    tags: 'Python · CDP · Chromium · 异步 · 反检测',
    url: 'https://github.com/ultrafunkamsterdam/nodriver',
  },
  {
    id: 'curl', title: 'curl', category: 'http', rating: 5.0,
    summary: '命令行 HTTP 客户端。先在终端验证请求，再把可用参数放进采集脚本。',
    tags: 'cURL · CLI · HTTP · 请求 · 响应头 · JSON',
    url: 'https://curl.se/',
  },
  {
    id: 'requests', title: 'Requests', category: 'http', rating: 5.0,
    summary: 'Python 同步 HTTP 库，适合验证接口、读写请求参数和判断响应状态。',
    tags: 'Python · HTTP · 同步 · 响应 · Session',
    url: 'https://requests.readthedocs.io/',
  },
  {
    id: 'httpx', title: 'HTTPX', category: 'http', rating: 4.5,
    summary: 'Python HTTP 客户端，支持同步与异步请求，适合为公开接口设置连接池和超时。',
    tags: 'Python · HTTP · 异步 · asyncio · 连接池 · 超时',
    url: 'https://www.python-httpx.org/',
  },
  {
    id: 'aiohttp', title: 'aiohttp', category: 'http', rating: 4.5,
    summary: 'Python asyncio HTTP 库，适合管理异步请求、连接池和超时。',
    tags: 'Python · asyncio · 异步 · HTTP · 连接池',
    url: 'https://docs.aiohttp.org/',
  },
  {
    id: 'reqwest', title: 'reqwest', category: 'http', rating: 4.0,
    summary: 'Rust HTTP 客户端，为采集程序提供请求、连接复用及响应读取等基础能力。',
    tags: 'Rust · HTTP · 异步 · Tokio · JSON · 连接复用',
    url: 'https://docs.rs/reqwest/',
  },
  {
    id: 'urllib3', title: 'urllib3', category: 'http', rating: 3.5,
    summary: 'Python 基础 HTTP 客户端，提供连接池、重试、代理与 TLS 配置，也是 Requests 的底层依赖。',
    tags: 'Python · 连接池 · 重试 · TLS · 代理',
    url: 'https://urllib3.readthedocs.io/en/stable/',
  },
  {
    id: 'axios', title: 'Axios', category: 'http', rating: 4.0,
    summary: 'JavaScript 常用的 HTTP 客户端，支持拦截器、取消请求、自动 JSON 与浏览器/Node.js 双端。',
    tags: 'JavaScript · Node.js · Promise · 拦截器 · HTTP',
    url: 'https://axios.rest/',
  },
  {
    id: 'httpie', title: 'HTTPie', category: 'http', rating: 3.5,
    summary: '面向开发者的命令行与桌面 HTTP 客户端，语法简洁，支持 JSON、会话、文件上传与 API 调试。',
    tags: 'CLI · API 调试 · JSON · HTTP/2 · 命令行',
    url: 'https://httpie.io/',
  },
  {
    id: 'postman', title: 'Postman', category: 'http', rating: 4.0,
    summary: '常用的 API 调试与协作平台，支持请求集合、环境变量、Mock、自动化测试与团队共享。',
    tags: 'API 调试 · 请求集合 · 环境变量 · Mock · 自动化测试',
    url: 'https://www.postman.com/',
  },
  {
    id: 'hoppscotch', title: 'Hoppscotch', category: 'http', rating: 3.5,
    summary: '开源 API 调试工具，支持 REST、GraphQL、WebSocket、SSE 与团队协作，可自行部署。',
    tags: '开源 · API 调试 · GraphQL · WebSocket · SSE',
    url: 'https://hoppscotch.io/',
  },
  {
    id: 'got', title: 'Got', category: 'http', rating: 4.0,
    summary: 'Node.js HTTP 请求库，支持重试、超时、重定向、流式响应与请求钩子，常用于编写采集脚本。',
    tags: 'Node.js · JavaScript · HTTP · 重试 · 流',
    url: 'https://github.com/sindresorhus/got',
  },
  {
    id: 'undici', title: 'Undici', category: 'http', rating: 4.0,
    summary: 'Node.js 官方维护的高性能 HTTP/1.1 客户端与 fetch 实现，适合高并发接口请求与连接池复用。',
    tags: 'Node.js · HTTP · fetch · 连接池 · 高性能',
    url: 'https://undici.nodejs.org/',
  },
  {
    id: 'beautiful-soup', title: 'Beautiful Soup', category: 'parse', rating: 5.0,
    summary: 'Python HTML/XML 解析库，适合快速抽取标题、正文、链接和表格。',
    tags: 'Python · bs4 · HTML · XML · CSS · 解析 · 表格',
    url: 'https://www.crummy.com/software/BeautifulSoup/',
  },
  {
    id: 'lxml', title: 'lxml', category: 'parse', rating: 4.5,
    summary: '将 HTML 或 XML 解析成元素树，用 XPath 或 CSS 提取正文和链接。',
    tags: 'Python · XML · HTML · CSS · XPath',
    url: 'https://lxml.de/',
  },
  {
    id: 'parsel', title: 'Parsel', category: 'parse', rating: 3.5,
    summary: '用 CSS、XPath 或 JMESPath 从本地 HTML 或 JSON 样本定位和抽取字段。',
    tags: 'Python · CSS · XPath · JMESPath · JSON · 选择器',
    url: 'https://parsel.readthedocs.io/',
  },
  {
    id: 'cheerio', title: 'Cheerio', category: 'parse', rating: 4.5,
    summary: 'JavaScript 静态 HTML/XML 解析库，可在 Node.js 中用熟悉的 CSS 选择器读取节点。',
    tags: 'Node.js · JavaScript · HTML · XML · CSS · DOM',
    url: 'https://cheerio.js.org/',
  },
  {
    id: 'selectolax', title: 'selectolax', category: 'parse', rating: 3.5,
    summary: '轻量的 Python HTML5 解析库，支持 CSS 选择器，适合批量解析 HTML 样本。',
    tags: 'Python · HTML5 · CSS · Lexbor · 选择器',
    url: 'https://selectolax.readthedocs.io/',
  },
  {
    id: 'rust-scraper', title: 'scraper (Rust)', category: 'parse', rating: 3.0,
    summary: 'Rust HTML 解析库，用 CSS 选择器从页面或片段提取内容。',
    tags: 'Rust · Cargo · HTML · CSS · 选择器',
    url: 'https://docs.rs/scraper/',
  },
  {
    id: 'jsoup', title: 'jsoup', category: 'parse', rating: 4.0,
    summary: 'Java HTML 解析器，提供 jQuery 风格 CSS 选择器、DOM 遍历与脏 HTML 清洗。',
    tags: 'Java · CSS 选择器 · DOM · HTML 清洗',
    url: 'https://jsoup.org/',
  },
  {
    id: 'anglesharp', title: 'AngleSharp', category: 'parse', rating: 3.0,
    summary: '.NET 的 HTML5/CSS 解析与 DOM 库，支持 CSS 选择器、LINQ 查询和浏览器式 DOM 操作。',
    tags: '.NET · C# · CSS 选择器 · DOM · HTML5',
    url: 'https://anglesharp.github.io/',
  },
  {
    id: 'goquery', title: 'goquery', category: 'parse', rating: 4.0,
    summary: 'Go 的类 jQuery HTML 解析库，基于 net/html，支持 CSS 选择器与链式遍历。',
    tags: 'Go · CSS 选择器 · net/html · 链式',
    url: 'https://github.com/PuerkitoBio/goquery',
  },
  {
    id: 'crawl4ai', title: 'Crawl4AI', category: 'ai', rating: 4.5,
    summary: '面向大模型的开源采集工具，把网页转换为干净的 Markdown 与结构化数据，适合 RAG 与智能体使用。',
    tags: 'Python · LLM · Markdown · RAG · Playwright',
    url: 'https://docs.crawl4ai.com/',
  },
  {
    id: 'firecrawl', title: 'Firecrawl', category: 'ai', rating: 4.0,
    summary: '开源网页抓取与搜索服务，可将站点转换为 Markdown 或结构化数据，常用于 AI 应用与知识库。',
    tags: 'API · Markdown · 搜索 · 抓取 · LLM',
    url: 'https://www.firecrawl.dev/',
  },
  {
    id: 'browser-use', title: 'Browser Use', category: 'ai', rating: 4.0,
    summary: '让 AI 代理直接操作浏览器的开源框架，适合自动点击、填表与页面信息提取。',
    tags: 'Python · AI Agent · 浏览器自动化 · 交互',
    url: 'https://browser-use.com/',
  },
  {
    id: 'stagehand', title: 'Stagehand', category: 'ai', rating: 4.0,
    summary: 'Browserbase 推出的 AI 浏览器自动化框架，用自然语言与代码混合驱动 Playwright。',
    tags: 'TypeScript · Playwright · AI · 浏览器自动化',
    url: 'https://stagehand.dev/',
  },
  {
    id: 'playwright-mcp', title: 'Playwright MCP', category: 'ai', rating: 4.5,
    summary: '微软 Playwright 团队官方 MCP 服务，让编码 Agent 通过无障碍快照操作页面，并可连接已登录的浏览器标签页。',
    tags: 'MCP · Playwright · TypeScript · 浏览器自动化 · AI Agent',
    url: 'https://github.com/microsoft/playwright-mcp',
  },
  {
    id: 'chrome-devtools-mcp', title: 'Chrome DevTools MCP', category: 'ai', rating: 4.5,
    summary: 'Chrome 官方 DevTools MCP 与 CLI，让 AI Agent 检查实时浏览器、调试网络与性能并复现页面问题。',
    tags: 'MCP · Chrome DevTools · CLI · AI Agent · 调试',
    url: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
  },
  {
    id: 'scrapegraphai', title: 'ScrapeGraphAI', category: 'ai', rating: 3.5,
    summary: '用大模型与图形化流水线定义抓取流程，自动从网页生成结构化结果。',
    tags: 'Python · LLM · 图工作流 · 结构化提取',
    url: 'https://docs.scrapegraphai.com/',
  },
  {
    id: 'jina-reader', title: 'Jina Reader', category: 'ai', rating: 4.5,
    summary: '把任意网页转换为适合大模型的 Markdown，支持正文抽取、截图与结构化输出，可调用 API 或自行部署。',
    tags: 'Markdown · Reader · API · RAG · 正文抽取',
    url: 'https://jina.ai/reader/',
  },
  {
    id: 'apify', title: 'Apify', category: 'ai', rating: 4.0,
    summary: '云端爬虫与自动化平台，提供现成 Actor 市场、代理与调度，可把采集结果导出为数据集或 API。',
    tags: '云平台 · Actor · 代理 · 调度 · 数据集',
    url: 'https://apify.com/',
  },
  {
    id: 'exa', title: 'Exa', category: 'ai', rating: 4.0,
    summary: '面向 AI 的语义搜索引擎与网页检索 API，适合为智能体、RAG 与调研补全外部资料。',
    tags: '语义搜索 · API · RAG · AI 检索',
    url: 'https://exa.ai/',
  },
  {
    id: 'tavily', title: 'Tavily', category: 'ai', rating: 4.0,
    summary: '为 AI 智能体设计的搜索与网页抽取 API，一次调用返回整理后的答案与来源链接。',
    tags: '搜索 API · 网页抽取 · AI Agent · RAG',
    url: 'https://tavily.com/',
  },
  {
    id: 'docling', title: 'Docling', category: 'ai', rating: 4.0,
    summary: 'IBM 开源文档解析工具，把 PDF、Word、PPT、图片等转换为 Markdown 与结构化 JSON，适合 RAG 语料处理。',
    tags: 'PDF · 文档解析 · Markdown · RAG · IBM',
    url: 'https://docling-project.github.io/docling/',
  },
  {
    id: 'curl-cffi', title: 'curl_cffi', category: 'reverse', rating: 4.5,
    summary: 'Python 的 curl 绑定，可模拟 Chrome、Firefox、Safari 的 TLS 与 HTTP/2 指纹，适合处理强校验站点的请求。',
    tags: 'Python · TLS 指纹 · JA3 · HTTP/2 · 浏览器模拟',
    url: 'https://github.com/lexiforest/curl_cffi',
  },
  {
    id: 'patchright', title: 'Patchright', category: 'reverse', rating: 4.0,
    summary: '基于 Playwright 的隐身补丁版本，修复 CDP 与运行环境泄漏，Python 与 Node.js 均可使用。',
    tags: 'Python · Node.js · Playwright · 隐身 · 反检测',
    url: 'https://github.com/Kaliiiiiiiiii-Vinyzu/patchright',
  },
  {
    id: 'scrapoxy', title: 'Scrapoxy', category: 'reverse', rating: 3.5,
    summary: '开源代理聚合与调度层，把多个云厂商或自建代理统一成单一入口，自动轮换 IP 与负载均衡。',
    tags: '代理池 · 轮换 IP · 负载均衡 · Docker · 自部署',
    url: 'https://scrapoxy.io/',
  },
  {
    id: 'proxy-py', title: 'proxy.py', category: 'reverse', rating: 3.5,
    summary: '轻量可编程的 Python 代理服务器，支持 HTTP/HTTPS、WebSocket 与插件扩展，适合本地抓包和请求改写。',
    tags: 'Python · 代理服务器 · 插件 · 抓包 · WebSocket',
    url: 'https://github.com/abhinavsingh/proxy.py',
  },
  {
    id: 'synchrony', title: 'Synchrony', category: 'reverse', rating: 3.5,
    summary: '面向 JavaScript 混淆代码的还原工具，用 AST 分析还原字符串数组、控制流平坦化与代理函数。',
    tags: 'JavaScript · 反混淆 · AST · 控制流 · 字符串还原',
    url: 'https://github.com/relative/synchrony',
  },
  {
    id: 'webcrack', title: 'WebCrack', category: 'reverse', rating: 4.0,
    summary: 'JavaScript 反混淆与解包工具，自动还原 webpack 打包、obfuscator.io 混淆和死代码。',
    tags: 'JavaScript · 反混淆 · webpack · obfuscator · 解包',
    url: 'https://github.com/j4k0xb/webcrack',
  },
  {
    id: 'ast-explorer', title: 'AST Explorer', category: 'reverse', rating: 4.5,
    summary: '在线 AST 查看与探索工具，支持 Babel、Acorn、TypeScript 等多种解析器，用来定位混淆代码结构。',
    tags: 'AST · JavaScript · Babel · Acorn · 在线工具',
    url: 'https://astexplorer.net/',
  },
  {
    id: 'beautifier', title: 'Beautifier', category: 'reverse', rating: 4.0,
    summary: 'JavaScript、HTML、CSS 在线美化与格式化工具，也是 js-beautify 的官方在线版。',
    tags: 'JavaScript · 格式化 · js-beautify · 在线工具',
    url: 'https://beautifier.io/',
  },
  {
    id: 'mini-racer', title: 'MiniRacer', category: 'reverse', rating: 3.5,
    summary: 'Python 内置 V8 运行时，可脱机执行抽取出的 JS 加密函数，不依赖浏览器和 Node.js 环境。',
    tags: 'Python · V8 · JS 运行时 · 加密还原',
    url: 'https://github.com/bpcreech/PyMiniRacer',
  },
  {
    id: 'pycryptodome', title: 'PyCryptodome', category: 'reverse', rating: 4.0,
    summary: 'Python 密码学工具包，提供 AES、RSA、椭圆曲线、哈希与 MAC 等算法，用来在 Python 里复现前端 JS 的加密与签名。',
    tags: 'Python · AES · RSA · 摘要 · 签名还原',
    url: 'https://www.pycryptodome.org/',
  },
  {
    id: 'tls-client', title: 'tls-client', category: 'reverse', rating: 4.0,
    summary: 'Go 编写的 HTTP 客户端，可配置 TLS 指纹、HTTP/2 与代理，并提供多语言绑定用于协议指纹测试。',
    tags: 'Go · TLS 指纹 · HTTP/2 · 代理',
    url: 'https://github.com/bogdanfinn/tls-client',
  },
  {
    id: 'javascript-deobfuscator', title: 'JavaScript Deobfuscator', category: 'reverse', rating: 4.0,
    summary: '基于 Babel AST 的 JavaScript 混淆还原工具，可展开控制流、还原字符串与对象访问，适合逆向分析。',
    tags: 'JavaScript · AST · 去混淆 · Babel',
    url: 'https://github.com/ben-sb/javascript-deobfuscator',
  },
  {
    id: 'frida', title: 'Frida', category: 'reverse', rating: 5.0,
    summary: '跨平台动态插桩工具，可在运行时 Hook 函数、跟踪调用与修改内存，常用于 App 与原生程序逆向分析。',
    tags: '动态插桩 · Hook · 逆向 · Android · iOS',
    url: 'https://frida.re/',
  },
  {
    id: 'objection', title: 'Objection', category: 'reverse', rating: 3.5,
    summary: '基于 Frida 的移动端运行时探索工具，无需编写脚本即可检查组件、绕过常见校验并调用方法。',
    tags: 'Frida · 移动安全 · Android · iOS · 运行时',
    url: 'https://github.com/sensepost/objection',
  },
  {
    id: 'jadx', title: 'jadx', category: 'reverse', rating: 4.5,
    summary: 'Android Dex 反编译工具，把 APK 中的 Dalvik 字节码还原为可读 Java 代码，支持命令行与 GUI。',
    tags: 'Android · APK · 反编译 · Java',
    url: 'https://github.com/skylot/jadx',
  },
  {
    id: 'apktool', title: 'Apktool', category: 'reverse', rating: 4.0,
    summary: 'Android APK 逆向工具，支持资源解包、Smali 反汇编、回编译与签名，便于分析应用结构。',
    tags: 'Android · APK · Smali · 资源解包',
    url: 'https://apktool.org/',
  },
  {
    id: 'kill-wxapkg', title: 'KillWxapkg', category: 'miniprogram', rating: 4.5,
    summary: '自动化微信小程序安全评估工具，支持 wxapkg 解密、解包、工程目录还原、Hook 与重新打包。',
    tags: '微信小程序 · wxapkg · 解包 · 源码还原 · Hook',
    url: 'https://github.com/Ackites/KillWxapkg',
  },
  {
    id: 'wedecode', title: 'wedecode', category: 'miniprogram', rating: 4.5,
    summary: '跨平台微信小程序反编译工具，自动还原 wxapkg 包内的页面、组件与源代码目录结构。',
    tags: '微信小程序 · wxapkg · 反编译 · 源码还原 · 跨平台',
    url: 'https://github.com/biggerstar/wedecode',
  },
  {
    id: 'wxapkg', title: 'wxapkg', category: 'miniprogram', rating: 4.0,
    summary: '跨平台微信小程序反编译 GUI 工具，支持扫描本机 wxapkg 文件、解密与解包。',
    tags: '微信小程序 · wxapkg · GUI · 扫描 · 解密',
    url: 'https://github.com/wux1an/wxapkg',
  },
  {
    id: 'wechat-open-devtools', title: 'WeChatOpenDevTools-Python', category: 'miniprogram', rating: 4.0,
    summary: '强制为 PC 微信小程序开启开发者工具调试入口，便于查看页面结构、网络请求与前端代码。',
    tags: '微信小程序 · DevTools · 调试 · 抓包 · PC 微信',
    url: 'https://github.com/JaveleyQAQ/WeChatOpenDevTools-Python',
  },
  {
    id: 'chrome-devtools', title: 'Chrome DevTools', category: 'debug', rating: 5.0,
    summary: '在自有或获授权的页面检查 DOM、设置断点和观察变量，理解网页数据如何渲染。',
    tags: 'JavaScript · Chrome · DevTools · 断点 · DOM · 源码分析 · 逆向基础',
    url: 'https://developer.chrome.com/docs/devtools/',
  },
  {
    id: 'firefox-devtools', title: 'Firefox DevTools', category: 'debug', rating: 4.0,
    summary: 'Firefox 开发者工具文档。用于检查获授权页面的 DOM、样式和前端代码。',
    tags: 'Firefox · DevTools · CSS · DOM · JavaScript · 断点',
    url: 'https://source.firefox.dev/docs/devtools-user/',
  },
  {
    id: 'mdn', title: 'MDN Web Docs', category: 'debug', rating: 4.5,
    summary: '查阅 HTML、CSS 选择器、DOM 和 XPath 参考，核对页面结构与元素匹配规则。',
    tags: 'HTML · CSS · XPath · DOM · 选择器',
    url: 'https://developer.mozilla.org/',
  },
  {
    id: 'mitmproxy', title: 'mitmproxy', category: 'debug', rating: 4.5,
    summary: '开源 HTTPS 抓包与改写工具，支持拦截请求响应、脚本扩展和离线回放，适合分析网页与 App 接口。',
    tags: 'HTTPS · 抓包 · 代理 · 请求改写 · 脚本',
    url: 'https://mitmproxy.org/',
  },
  {
    id: 'reqable', title: 'Reqable', category: 'debug', rating: 4.0,
    summary: '跨平台 API 抓包与调试工具，支持 HTTP/2、HTTPS 解密、重写、断点与移动端证书配置。',
    tags: '抓包 · HTTPS · 重写 · 断点 · 移动端',
    url: 'https://reqable.com/',
  },
  {
    id: 'whistle', title: 'Whistle', category: 'debug', rating: 4.0,
    summary: '基于 Node.js 的跨平台抓包与代理调试工具，用规则改写请求响应，支持 HTTPS、WebSocket 与移动端调试。',
    tags: 'Node.js · 代理 · 抓包 · 规则 · HTTPS · WebSocket',
    url: 'https://wproxy.org/whistle/',
  },
  {
    id: 'proxyman', title: 'Proxyman', category: 'debug', rating: 4.0,
    summary: 'macOS 与移动端原生 HTTPS 抓包工具，提供证书助手、断点、脚本与多端协同调试。',
    tags: 'macOS · iOS · Android · HTTPS · 抓包 · 脚本',
    url: 'https://proxyman.com/',
  },
  {
    id: 'wireshark', title: 'Wireshark', category: 'debug', rating: 4.0,
    summary: '开源网络协议分析器，捕获并解析 TCP、TLS、HTTP 等数据包，适合排查连接与握手问题。',
    tags: '网络抓包 · 协议分析 · TCP · TLS · pcap',
    url: 'https://www.wireshark.org/',
  },
  {
    id: 'burp-suite', title: 'Burp Suite', category: 'debug', rating: 4.5,
    summary: 'Web 安全测试套件，包含拦截代理、Repeater、Intruder 与扫描器，适合分析登录流程和接口参数。',
    tags: '安全测试 · 拦截代理 · 重放 · 参数爆破 · 扫描',
    url: 'https://portswigger.net/burp',
  },
  {
    id: 'cyberchef', title: 'CyberChef', category: 'debug', rating: 4.5,
    summary: '浏览器端数据处理工作台，覆盖编码解码、加密、压缩、JSON/URL 等操作，用来还原参数与响应。',
    tags: '编解码 · 加密 · 数据转换 · 在线工具',
    url: 'https://gchq.github.io/CyberChef/',
  },
  {
    id: 'regex101', title: 'regex101', category: 'debug', rating: 4.0,
    summary: '正则表达式在线调试器，支持 PCRE、Python、JavaScript 等风格，提供匹配解释与测试用例。',
    tags: '正则 · 调试 · PCRE · Python · JavaScript',
    url: 'https://regex101.com/',
  },
  {
    id: 'jwt-io', title: 'JWT.io', category: 'debug', rating: 3.5,
    summary: 'JWT 在线解码与签名验证工具，用来核对登录态 Token 的 Header、Payload 与签名算法。',
    tags: 'JWT · Token · 解码 · 签名 · 鉴权',
    url: 'https://jwt.io/',
  },
  {
    id: 'http-toolkit', title: 'HTTP Toolkit', category: 'debug', rating: 4.5,
    summary: '开源 HTTP(S) 抓包与调试工具，一键拦截桌面、浏览器与移动端流量，支持断点修改、Mock 与请求导出。',
    tags: 'HTTP · HTTPS · 抓包 · 断点 · Mock',
    url: 'https://httptoolkit.com/',
  },
  {
    id: 'caido', title: 'Caido', category: 'debug', rating: 4.0,
    summary: '现代化的轻量 Web 安全测试代理，提供请求拦截、重放、自动匹配与插件扩展，可作为 Burp 的替代选择。',
    tags: 'Web 安全 · 代理 · 拦截 · 重放',
    url: 'https://caido.io/',
  },
  {
    id: 'celery', title: 'Celery', category: 'jobs', rating: 4.0,
    summary: 'Python 分布式任务队列，把抓取、清洗、入库拆成异步任务并水平扩展。',
    tags: 'Python · 任务队列 · 分布式 · 异步',
    url: 'https://docs.celeryq.dev/en/stable/',
  },
  {
    id: 'airflow', title: 'Apache Airflow', category: 'jobs', rating: 4.0,
    summary: 'Python 编写的工作流调度平台，用 DAG 编排采集、清洗与入库任务，支持定时、重试和监控。',
    tags: 'Python · DAG · 调度 · 工作流 · 重试',
    url: 'https://airflow.apache.org/',
  },
  {
    id: 'prefect', title: 'Prefect', category: 'jobs', rating: 4.0,
    summary: 'Python 数据工作流编排框架，用装饰器定义任务流，支持重试、缓存、并发与运行监控。',
    tags: 'Python · 工作流 · 编排 · 重试 · 缓存',
    url: 'https://www.prefect.io/',
  },
  {
    id: 'dagster', title: 'Dagster', category: 'jobs', rating: 4.0,
    summary: '面向数据资产的编排平台，以 Asset 为中心管理采集、清洗与落库依赖，支持本地开发与调度。',
    tags: '数据编排 · Asset · 调度 · 依赖 · Python',
    url: 'https://dagster.io/',
  },
  {
    id: 'yuanrenxue', title: '猿人学', category: 'practice', rating: 5.0,
    summary: '国内知名的爬虫逆向刷题平台，题目覆盖 JS 混淆、动态 Cookie、验证码、WASM 与环境检测，提交计算结果验证通过。',
    tags: 'JS 逆向 · 混淆 · 动态 Cookie · 验证码 · WASM',
    url: 'https://match.yuanrenxue.cn/',
    editions: [
      { label: '第一届', url: 'https://match.yuanrenxue.cn/' },
      { label: '第二届', url: 'https://match2023.yuanrenxue.cn/' },
      { label: '第三届', url: 'https://match2025.yuanrenxue.cn/match2025/' },
    ],
    guides: [
      { label: 'B站题解视频', kind: 'video', url: 'https://search.bilibili.com/all?keyword=%E7%8C%BF%E4%BA%BA%E5%AD%A6%20%E9%A2%98%E8%A7%A3' },
    ],
  },
  {
    id: 'spider-demo', title: 'SpiderDemo', category: 'practice', rating: 4.5,
    summary: '分层级反爬练习靶场，覆盖 JS 逆向解密、验证码识别、WASM 逆向和 Protobuf 协议解析等题型。',
    tags: 'JS 逆向 · 验证码 · WASM · Protobuf · 反爬',
    url: 'https://spiderdemo.cn/',
  },
  {
    id: 'spider-buf', title: 'SpiderBuf', category: 'practice', rating: 4.5,
    summary: '面向 Python 爬虫的实战靶场，覆盖 HTML 解析、分页、JS 混淆、反调试和浏览器检测对抗，附参考代码与部分视频教程。',
    tags: 'Python · JS 逆向 · 混淆 · 反调试 · 浏览器检测',
    url: 'https://spiderbuf.cn/',
    guides: [
      { label: '官方题解文章', kind: 'article', url: 'https://spiderbuf.cn/articles' },
      { label: '官方视频教程', kind: 'video', url: 'https://space.bilibili.com/387313518/channel/seriesdetail?sid=282719' },
    ],
  },
  {
    id: 'scrape-center', title: 'Scrape Center', category: 'practice', rating: 4.5,
    summary: '《Python3 网络爬虫开发实战》配套案例平台，覆盖 SSR、SPA、Ajax、反爬、验证码、模拟登录与 App 采集。',
    tags: 'Python · SSR · SPA · Ajax · 模拟登录 · 反爬',
    url: 'https://scrape.center/',
  },
  {
    id: 'mashangpa', title: '码上爬', category: 'practice', rating: 4.0,
    summary: '一站式爬虫刷题平台，题目围绕请求校验、Referer 校验、debugger 反调试等实战场景设计。',
    tags: 'JS 逆向 · 反调试 · 请求校验 · 刷题',
    url: 'https://www.mashangpa.com/',
    guides: [
      { label: 'B站题解视频', kind: 'video', url: 'https://search.bilibili.com/all?keyword=%E7%A0%81%E4%B8%8A%E7%88%AC%20%E9%A2%98%E8%A7%A3' },
    ],
  },
  {
    id: 'books-sandbox', title: 'Books to Scrape', category: 'practice', rating: 3.0,
    summary: '开放的虚拟书店。练习从列表提取书名、价格和图书详情。',
    tags: '授权练习 · 静态 HTML · 列表 · 分页 · 详情',
    url: 'https://books.toscrape.com/',
  },
  {
    id: 'quotes-sandbox', title: 'Quotes to Scrape', category: 'practice', rating: 3.0,
    summary: '开放的名言列表。练习抽取正文、作者和标签，并处理结果分页。',
    tags: '授权练习 · HTML · 作者 · 标签 · 分页',
    url: 'https://quotes.toscrape.com/',
  },
  {
    id: 'scrape-this-site', title: 'Scrape This Site', category: 'practice', rating: 3.0,
    summary: '面向采集学习的公开沙箱。适合练习结构化列表、表格和分页。',
    tags: '授权练习 · 表格 · 搜索 · 分页 · 表单',
    url: 'https://www.scrapethissite.com/',
  },
  {
    id: 'httpbin', title: 'httpbin', category: 'practice', rating: 4.0,
    summary: '公开的 HTTP 请求与响应测试站，适合少量验证状态码、参数与响应格式，不作压测。',
    tags: '授权练习 · HTTP · 响应 · 状态码 · API',
    url: 'https://httpbin.org/',
  },
  {
    id: 'saucedemo', title: 'Sauce Demo', category: 'practice', rating: 3.0,
    summary: 'Sauce Labs 的电商练习站，包含登录、排序、购物车与结算流程，适合浏览器自动化练习。',
    tags: '电商 · 登录 · 购物车 · 端到端',
    url: 'https://www.saucedemo.com/',
  },
  {
    id: 'webscraper-test-sites', title: 'Web Scraper Test Sites', category: 'practice', rating: 3.5,
    summary: 'Web Scraper 提供的练习站点集合，覆盖列表、分页、电商详情与 JavaScript 渲染。',
    tags: '分页 · 列表 · 详情 · 动态页面',
    url: 'https://www.webscraper.io/test-sites',
  },
  {
    id: 'swagger-petstore', title: 'Swagger Petstore', category: 'practice', rating: 3.5,
    summary: 'Swagger 官方公开示例 API，覆盖宠物、订单与用户增删改查，适合练习 REST 接口调用与鉴权。',
    tags: '授权练习 · REST · OpenAPI · Swagger · CRUD',
    url: 'https://petstore.swagger.io/',
  },
  {
    id: 'reqres', title: 'ReqRes', category: 'practice', rating: 3.5,
    summary: '公开的 REST 测试 API，提供用户列表、分页、登录与注册等接口，适合验证请求封装和状态码处理。',
    tags: '授权练习 · REST · 分页 · 登录 · 状态码',
    url: 'https://reqres.in/',
  },
  {
    id: 'fiddler', title: 'Fiddler Classic', category: 'tools', rating: 4.5,
    summary: 'Windows 平台常用的 HTTP/HTTPS 抓包调试代理，支持请求断点、会话对比、脚本扩展与移动端证书配置。',
    tags: '抓包 · HTTPS · 代理 · 断点 · Windows',
    url: 'https://www.telerik.com/fiddler/fiddler-classic',
  },
  {
    id: 'charles', title: 'Charles', category: 'tools', rating: 4.5,
    summary: '跨平台 HTTP/HTTPS 抓包代理，支持断点修改、请求重放、Map Local/Remote 与移动端证书调试。',
    tags: '抓包 · HTTPS · 代理 · 断点 · 跨平台',
    url: 'https://www.charlesproxy.com/',
  },
  {
    id: 'wappalyzer', title: 'Wappalyzer', category: 'tools', rating: 4.5,
    summary: '识别目标站点使用的框架、CDN、分析工具与后端技术，为选择采集方式和评估反爬成本提供参考。',
    tags: '浏览器扩展 · 技术栈识别 · 指纹 · CDN · 采集评估',
    url: 'https://www.wappalyzer.com/',
  },
  {
    id: 'selectorshub', title: 'SelectorsHub', category: 'tools', rating: 4.5,
    summary: '浏览器扩展，可视生成并校验 XPath、CSS 与 Playwright 定位器，支持 Shadow DOM、iframe 和 SVG 元素。',
    tags: '浏览器扩展 · XPath · CSS · Playwright · Shadow DOM',
    url: 'https://selectorshub.com/',
  },
  {
    id: 'cookie-editor', title: 'Cookie-Editor', category: 'tools', rating: 4.5,
    summary: '浏览器 Cookie 管理扩展，查看、编辑、导入导出站点 Cookie，便于复现登录态与排查鉴权字段。',
    tags: '浏览器扩展 · Cookie · 登录态 · 导入导出',
    url: 'https://github.com/Moustachauve/cookie-editor',
  },
  {
    id: 'tampermonkey', title: 'Tampermonkey', category: 'tools', rating: 4.5,
    summary: '用户脚本管理器，在页面加载前后注入自定义 JS，适合调试页面行为、改写请求参数与验证采集逻辑。',
    tags: '浏览器扩展 · 用户脚本 · JavaScript · 调试 · 页面注入',
    url: 'https://www.tampermonkey.net/',
  },
  {
    id: 'singlefile', title: 'SingleFile', category: 'tools', rating: 4.0,
    summary: '将完整网页连同样式、图片与字体保存为单个 HTML 文件，方便离线对照 DOM 与复现解析结果。',
    tags: '浏览器扩展 · 页面保存 · 离线样本 · HTML · 复现',
    url: 'https://github.com/gildas-lormeau/SingleFile',
  },
  {
    id: 'zero-omega', title: 'ZeroOmega', category: 'tools', rating: 4.5,
    summary: 'SwitchyOmega 的 Manifest V3 维护分支，按域名规则切换 HTTP、HTTPS 与 SOCKS 代理，适配新版 Chrome 与 Edge。',
    tags: '浏览器扩展 · 代理切换 · Manifest V3 · 规则匹配',
    url: 'https://github.com/zero-peak/ZeroOmega',
  },
  {
    id: 'jq', title: 'jq', category: 'tools', rating: 4.5,
    summary: '轻量命令行 JSON 处理器，用切片、过滤、映射与转换表达式快速整理接口响应和采集结果。',
    tags: 'CLI · JSON · 数据处理 · 管道 · 开源',
    url: 'https://jqlang.org/',
  },
  {
    id: 'proxifier', title: 'Proxifier', category: 'tools', rating: 4.0,
    summary: '桌面应用透明代理工具，按规则把指定程序的流量转发到代理链，便于验证非浏览器客户端和抓包环境。',
    tags: 'Windows · macOS · 代理链 · 规则 · 流量转发',
    url: 'https://www.proxifier.com/',
  },
  {
    id: 'apifox', title: 'Apifox', category: 'tools', rating: 4.5,
    summary: '国产一体化 API 协作平台，覆盖接口设计、调试、Mock、自动化测试与文档管理，适合接口联调。',
    tags: 'API · 调试 · Mock · 自动化测试 · 文档',
    url: 'https://apifox.com/',
  },
  {
    id: 'bruno', title: 'Bruno', category: 'tools', rating: 4.0,
    summary: '开源轻量 API 客户端，请求集合以纯文本保存在项目目录中，方便用 Git 管理接口脚本。',
    tags: 'API · 客户端 · 开源 · Git · 离线',
    url: 'https://www.usebruno.com/',
  },
  {
    id: 'dbeaver', title: 'DBeaver', category: 'tools', rating: 4.5,
    summary: '通用开源数据库管理工具，支持 MySQL、PostgreSQL、SQLite 等数据库连接与 SQL 编辑，方便直接检查采集结果。',
    tags: '数据库 · SQL · MySQL · PostgreSQL · SQLite',
    url: 'https://dbeaver.io/',
  },
  {
    id: 'vscode', title: 'Visual Studio Code', category: 'tools', rating: 5.0,
    summary: '主流代码编辑器，扩展生态覆盖 Python、JavaScript、JSON、Git 与远程开发，适合编写和调试采集脚本。',
    tags: '编辑器 · Python · JavaScript · Git · 调试',
    url: 'https://code.visualstudio.com/',
  },
  ] as const satisfies readonly ResourceRecord[]

export type CuratedResource = (typeof curatedResources)[number] & {
  editions?: readonly ResourceEdition[]
  guides?: readonly ResourceGuide[]
}

export function bookmarkCategoryFor(category: CatalogCategory): PersonalResourceCategory {
  return catalogCategories.find(item => item.key === category)!.bookmarkCategory
}

export function filterCuratedResources(category: CatalogCategory | '', query: string): CuratedResource[] {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
  const terms = normalize(query).trim().split(/\s+/).filter(Boolean)
  const searchableCategory = new Map<string, string>(catalogCategories.map(item => [item.key, item.label]))
  return (curatedResources as readonly CuratedResource[]).filter(item => {
    if (category && item.category !== category) return false
    const editionText = item.editions?.map(edition => `${edition.label} ${edition.url}`).join(' ') ?? ''
    const guideText = item.guides?.map(guide => `${guide.label} ${guide.kind} ${guide.url}`).join(' ') ?? ''
    const haystack = normalize([item.title, item.summary, item.tags, searchableCategory.get(item.category), item.url, editionText, guideText].join(' '))
    return terms.every(term => haystack.includes(term))
  })
}

