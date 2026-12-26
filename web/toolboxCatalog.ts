export const extras={
  curlFeapder:"Feapder 模板",header:"格式化 Header",cookie:"格式化 Cookie",diff:"比较文本",
  json:"无损格式化 JSON",js:"格式化 JavaScript",html:"格式化 HTML",css:"格式化 CSS",xml:"格式化 XML",
  dict:"生成 Python 字典",sql:"SQL 与参数",sqlOnly:"仅 SQL",sqlParams:"仅参数",
  hex:"SHA-256",sha512:"SHA-512",entities:"解码 HTML 实体",jsonText:"解码 JSON 转义",
  urlInfo:"分解网址",time:"转换日期 / 时间戳"
} as const;

// A stable ID is the only part of an opened tool that the finder remembers.
const commandModes={
  requests:"curl python 请求 代码 req",feapder:"curl python 请求 代码",
  header:"headers 请求头 http 报文",cookie:"cookies 饼干 请求头",url:"网址 链接 url 参数 query",
  format:"beautify prettify 缩进 js json html css xml",dict:"dict python 字典",sql:"sqlite postgres insert 写入",
  encoding:"base64 encode decode 去重 编码 解码",diff:"patch compare 比较 文本 对比",
  time:"unix epoch ISO 8601 时间戳",hash:"sha256 sha512 digest 哈希 校验"
} satisfies Record<ModeId,string>;

export type CatalogEntry={id:string;label:string;mode:ModeId;action:string;keys:string;domId?:string};

// Fine-grained entries remain registered for Ctrl+K quick finder so users can
// jump straight to any specific operation (e.g. URL 解码, Base64 编码, cURL 请求体).
// The sidebar consolidates these into 10 cohesive core tools + top mode tabs.
// Every tool the user can open is one explicit sidebar entry; the workspace
// has no secondary action toolbar. domId keeps older automation ids stable.
export const toolGroups:[string,CatalogEntry[]][]=[
  ["格式化",[
    {id:"json-pretty",label:"格式化 JSON",mode:"format",action:extras.json,domId:"toolMode-format",keys:"json format 无损 字段 缩进 代码格式化"},
    {id:"json-mini",label:"压缩 JSON",mode:"format",action:"JSON · 压缩",keys:"json compact minify 压缩"},
    {id:"json-lines",label:"转 JSONL",mode:"format",action:"JSON 数组 → JSONL",keys:"jsonl ndjson 数组 逐行"},
    {id:"json-array",label:"转 JSON 数组",mode:"format",action:"JSONL → JSON 数组",keys:"jsonl ndjson 合并 数组"},
    {id:"js-format",label:"格式化 JavaScript",mode:"format",action:extras.js,keys:"js beautify javascript"},
    {id:"html-format",label:"格式化 HTML",mode:"format",action:extras.html,keys:"html beautify"},
    {id:"xml-format",label:"格式化 XML",mode:"format",action:extras.xml,keys:"xml beautify"},
    {id:"css-format",label:"格式化 CSS",mode:"format",action:extras.css,keys:"css beautify"},
    {id:"header",label:"Header 格式化",mode:"header",action:extras.header,domId:"toolMode-header",keys:"headers 请求头 http 报文"},
    {id:"cookie",label:"Cookie 格式化",mode:"cookie",action:extras.cookie,domId:"toolMode-cookie",keys:"cookies 饼干 请求头"}
  ]],
  ["JSON 转换",[
    {id:"dict",label:"JSON → Python 字典",mode:"dict",action:extras.dict,domId:"toolMode-dict",keys:"dict python 字典"},
    {id:"sql",label:"JSON → SQL",mode:"sql",action:extras.sql,domId:"toolMode-sql",keys:"sqlite postgres insert 写入"},
    {id:"sql-only",label:"仅 SQL",mode:"sql",action:extras.sqlOnly,keys:"insert sql 仅生成"},
    {id:"sql-params",label:"仅参数",mode:"sql",action:extras.sqlParams,keys:"sql bind 参数"}
  ]],
  ["cURL 工具",[
    {id:"curl-python",label:"cURL → Requests",mode:"requests",action:"Python 模板",domId:"toolMode-requests",keys:"curl python 请求 代码 req 模板"},
    {id:"curl-feapder",label:"cURL → Feapder",mode:"feapder",action:extras.curlFeapder,domId:"toolMode-feapder",keys:"curl python 请求 代码 feapder 模板"},
    {id:"curl",label:"解析 cURL",mode:"requests",action:"解析 cURL",keys:"curl inspection 请求 解析"},
    {id:"curl-query",label:"查询参数",mode:"requests",action:"查询参数",keys:"curl query params 查询参数"},
    {id:"curl-head",label:"请求头",mode:"requests",action:"请求头",keys:"curl headers 请求头"},
    {id:"curl-body",label:"请求体",mode:"requests",action:"请求体",keys:"curl body payload 正文"}
  ]],
  ["URL 工具",[
    {id:"url-info",label:"分解网址",mode:"url",action:extras.urlInfo,domId:"toolMode-url",keys:"网址 链接 url 参数 query 工具"},
    {id:"url-encode",label:"URL 编码",mode:"url",action:"URL · 编码",keys:"百分号 percent uri encode 编码"},
    {id:"url-decode",label:"URL 解码",mode:"url",action:"URL · 解码",keys:"百分号 percent uri decode 解码"},
    {id:"url-query",label:"拆分 URL 参数",mode:"url",action:"URL · 参数拆分",keys:"query search params 网址 参数"}
  ]],
  ["文本处理",[
    {id:"diff",label:"文本对比",mode:"diff",action:extras.diff,domId:"toolMode-diff",keys:"patch compare 比较 文本 对比"},
    {id:"base64-encode",label:"Base64 编码",mode:"encoding",action:"Base64 · UTF-8 编码",domId:"toolMode-encoding",keys:"b64 encode UTF-8 编码与解码 编码"},
    {id:"base64-decode",label:"Base64 解码",mode:"encoding",action:"Base64 · UTF-8 解码",keys:"b64 decode UTF-8 编码与解码 解码"},
    {id:"html-entity",label:"解码 HTML 实体",mode:"encoding",action:extras.entities,keys:"entity 转义 html 实体"},
    {id:"json-text",label:"解码 JSON 转义",mode:"encoding",action:extras.jsonText,keys:"unicode escape 字符串 json 转义"},
    {id:"unique",label:"逐行去重",mode:"encoding",action:"文本 · 去重并移除空行",keys:"uniq distinct 空行 去重"}
  ]],
  ["其他工具",[
    {id:"time",label:"转换日期 / 时间戳",mode:"time",action:extras.time,domId:"toolMode-time",keys:"unix epoch ISO 8601 时间戳 时间转换 日期"},
    {id:"unix-iso",label:"时间戳转 ISO",mode:"time",action:"Unix 时间 → ISO 8601",keys:"unix epoch timestamp 时间戳"},
    {id:"date-ms",label:"日期转毫秒",mode:"time",action:"日期 → 毫秒时间戳",keys:"iso timestamp 秒 UTC 日期"},
    {id:"sha256",label:"SHA-256",mode:"hash",action:extras.hex,domId:"toolMode-hash",keys:"sha256 哈希 摘要 digest"},
    {id:"sha512",label:"SHA-512",mode:"hash",action:extras.sha512,keys:"sha512 哈希 摘要 digest"}
  ]]
];

export function toolboxCommands(){
  return toolGroups.flatMap(([group,entries])=>entries.map(entry=>({
    id:entry.id,label:entry.label,keys:[group,entry.keys,commandModes[entry.mode],entry.action].join(" "),
    mode:entry.mode,action:entry.action
  })));
}

type ModeSpec={label:string;primary:string;more:string[];placeholder:string;description:string;live?:true;raw?:true};
export const modes={
  requests:{label:"cURL 解析与转换",primary:"Python 模板",more:["解析 cURL","查询参数","请求头","请求体"],placeholder:"curl 'https://api.example.invalid/v1/items?page=1' -H 'Accept: application/json'",description:"实时解析或生成请求代码，仅在本机处理，不发送。",live:true,raw:true},
  feapder:{label:"cURL 解析与转换",primary:extras.curlFeapder,more:["解析 cURL","Python 模板","查询参数","请求头"],placeholder:"curl 'https://api.example.invalid/v1/items?page=1' -H 'Accept: application/json'",description:"生成 feapder.Request；不启动爬虫，也不联网。",live:true,raw:true},
  header:{label:"Header 格式化",primary:extras.header,more:[],placeholder:"Accept: application/json\nX-Request-Id: demo",description:"按原顺序输出名称与值；重复项不会合并。",raw:true},
  cookie:{label:"Cookie 格式化",primary:extras.cookie,more:[],placeholder:"Cookie: name=demo; lang=zh-CN",description:"解析 Cookie 请求头；不是响应的 Set-Cookie。",raw:true},
  url:{label:"URL 工具",primary:extras.urlInfo,more:["URL · 参数拆分","URL · 编码","URL · 解码"],placeholder:"https://example.invalid/api?tag=a&tag=b",description:"只解析和转换，不打开网址。"},
  format:{label:"JSON 处理",primary:extras.json,more:[extras.js,extras.html,extras.xml,extras.css,"JSON · 压缩","JSON 数组 → JSONL","JSONL → JSON 数组"],placeholder:'{"task":"资讯列表采集","pages":50,"active":true}',description:"纯本地转换，不渲染 HTML，也不执行代码。"},
  dict:{label:"JSON → Python 字典",primary:extras.dict,more:[],placeholder:'{"name":"demo","enabled":true,"value":null}',description:"只解析 JSON，输出 Python 字典字面量；不执行 Python。"},
  sql:{label:"JSON → SQL",primary:extras.sql,more:[extras.sqlOnly,extras.sqlParams],placeholder:'[{"id":1,"title":"示例"},{"id":2,"title":"测试"}]',description:"生成 INSERT 与绑定参数，不拼接数据值，不连接数据库。"},
  encoding:{label:"编码与转义",primary:"Base64 · UTF-8 编码",more:["Base64 · UTF-8 编码","Base64 · UTF-8 解码",extras.entities,extras.jsonText,"文本 · 去重并移除空行"],placeholder:"输入需要编码、解码、反转义或去重的文本…",description:"显式选择转换方式，纯本地处理。"},
  diff:{label:"文本对比",primary:extras.diff,more:[],placeholder:"粘贴原文本…",description:"逐行比较，输出统一差异；不把内容提交给外部服务。"},
  time:{label:"时间转换",primary:extras.time,more:["Unix 时间 → ISO 8601","日期 → 毫秒时间戳"],placeholder:"1700000000000 或 2026-12-15T12:00:00+08:00",description:"ISO 输入需含时区；仅日期按 UTC。输出 UTC、秒和毫秒。"},
  hash:{label:"文本摘要",primary:extras.hex,more:[extras.sha512],placeholder:"输入要算摘要的文字…",description:"按 UTF-8 在本机计算 SHA-256 / SHA-512，不上传。"}
} satisfies Record<string,ModeSpec>;

export type ModeId=keyof typeof modes;

export type CoreToolCategory="格式与结构"|"网络与请求"|"编码与文本";
export type CoreSubAction={
  id:string;
  label:string;
  mode:ModeId;
  action:string;
  keys:string;
  domId?:string;
  indentable?:true;
  placeholder?:string;
  sample?:string;
  sampleAfter?:string;
  inputLabel?:string;
  outputLabel?:string;
};
export type CoreToolSpec={
  id:string;
  label:string;
  category:CoreToolCategory;
  icon:ModeId;
  defaultPinned?:true;
  keys:string;
  actions:CoreSubAction[];
};

export const CORE_CATEGORIES:CoreToolCategory[]=["格式与结构","网络与请求","编码与文本"];

export const coreTools:CoreToolSpec[]=[
  {
    id:"json",
    label:"JSON 处理",
    category:"格式与结构",
    icon:"format",
    defaultPinned:true,
    keys:"json 格式化 压缩 jsonl ndjson 数组 缩进 无损",
    actions:[
      {id:"json-pretty",label:"格式化",mode:"format",action:extras.json,domId:"toolMode-format",indentable:true,inputLabel:"原文",outputLabel:"格式化结果",keys:"格式化 json pretty format 无损 缩进 代码格式化",placeholder:'{"task":"资讯列表采集","group":"华夏经纬网","pages":50}',sample:'{"task":"资讯列表采集","group":"华夏经纬网","pages":50,"active":true,"fields":["标题","发布时间","正文"]}'},
      {id:"json-mini",label:"压缩",mode:"format",action:"JSON · 压缩",domId:"toolEntry-json-mini",inputLabel:"原文",outputLabel:"压缩结果",keys:"压缩 json compact minify",placeholder:'{\n  "task": "资讯列表采集",\n  "pages": 50\n}',sample:'{\n  "task": "资讯列表采集",\n  "group": "华夏经纬网",\n  "pages": 50,\n  "active": true\n}'},
      {id:"json-lines",label:"JSONL",mode:"format",action:"JSON 数组 → JSONL",domId:"toolEntry-json-lines",inputLabel:"原文",outputLabel:"JSONL 结果",keys:"转 jsonl ndjson 数组 逐行",placeholder:'[{"id":1,"title":"示例"},{"id":2,"title":"测试"}]',sample:'[{"id":1,"title":"资讯一"},{"id":2,"title":"资讯二"},{"id":3,"title":"资讯三"}]'},
      {id:"json-array",label:"转数组",mode:"format",action:"JSONL → JSON 数组",domId:"toolEntry-json-array",indentable:true,inputLabel:"JSONL 原文",outputLabel:"JSON 数组结果",keys:"转 json 数组 jsonl ndjson 合并",placeholder:'{"id":1}\n{"id":2}',sample:'{"id":1,"title":"资讯一"}\n{"id":2,"title":"资讯二"}\n{"id":3,"title":"资讯三"}'}
    ]
  },
  {
    id:"curl",
    label:"cURL 解析与转换",
    category:"网络与请求",
    icon:"requests",
    defaultPinned:true,
    keys:"curl requests feapder python 解析 请求头 查询参数 请求体",
    actions:[
      {id:"curl-python",label:"转 Requests",mode:"requests",action:"Python 模板",domId:"toolMode-requests",inputLabel:"cURL 命令",outputLabel:"Requests 代码",keys:"curl requests python 模板 请求 代码",sample:"curl 'https://api.example.invalid/v1/items?page=1&size=20' -H 'Accept: application/json' -H 'X-Client: seitti'"},
      {id:"curl-feapder",label:"转 Feapder",mode:"feapder",action:extras.curlFeapder,domId:"toolMode-feapder",inputLabel:"cURL 命令",outputLabel:"Feapder 代码",keys:"curl feapder python 模板 请求 代码",sample:"curl 'https://api.example.invalid/v1/items?page=1&size=20' -H 'Accept: application/json' -H 'X-Client: seitti'"},
      {id:"curl",label:"解析结构",mode:"requests",action:"解析 cURL",inputLabel:"cURL 命令",outputLabel:"解析结果",keys:"解析 curl inspection 结构",sample:"curl 'https://api.example.invalid/v1/items?page=1&size=20' -X POST -H 'Content-Type: application/json' --data-raw '{\"keyword\":\"seitti\"}'"},
      {id:"curl-query",label:"查询参数",mode:"requests",action:"查询参数",inputLabel:"cURL 命令",outputLabel:"查询参数",keys:"curl query params 查询参数",sample:"curl 'https://api.example.invalid/v1/items?page=1&size=20&tag=news'"},
      {id:"curl-head",label:"请求头",mode:"requests",action:"请求头",inputLabel:"cURL 命令",outputLabel:"请求头",keys:"curl headers 请求头",sample:"curl 'https://api.example.invalid/v1/items' -H 'Accept: application/json' -H 'User-Agent: Seitti/0.3'"},
      {id:"curl-body",label:"请求体",mode:"requests",action:"请求体",inputLabel:"cURL 命令",outputLabel:"请求体",keys:"curl body payload 请求体 正文",sample:"curl 'https://api.example.invalid/v1/items' -H 'Content-Type: application/json' --data-raw '{\"page\":1,\"limit\":20}'"}
    ]
  },
  {
    id:"json-convert",
    label:"JSON 转换",
    category:"格式与结构",
    icon:"dict",
    keys:"json python dict 字典 sql sqlite postgres insert 参数",
    actions:[
      {id:"dict",label:"Python 字典",mode:"dict",action:extras.dict,domId:"toolMode-dict",inputLabel:"JSON 原文",outputLabel:"Python 字典",keys:"json python dict 字典",placeholder:'{"name":"demo","enabled":true,"value":null}',sample:'{"name":"seitti","enabled":true,"retries":3,"proxy":null,"tags":["news","rss"]}'},
      {id:"sql",label:"SQL 与参数",mode:"sql",action:extras.sql,domId:"toolMode-sql",inputLabel:"JSON 原文",outputLabel:"SQL 与参数",keys:"json sql sqlite postgres insert 写入",placeholder:'[{"id":1,"title":"示例"},{"id":2,"title":"测试"}]',sample:'[{"id":1,"title":"华夏经纬网资讯","active":true},{"id":2,"title":"行业公告","active":false}]'},
      {id:"sql-only",label:"仅 SQL",mode:"sql",action:extras.sqlOnly,inputLabel:"JSON 原文",outputLabel:"SQL 语句",keys:"仅 sql insert",placeholder:'[{"id":1,"title":"示例"}]',sample:'[{"id":1,"title":"华夏经纬网资讯","active":true},{"id":2,"title":"行业公告","active":false}]'},
      {id:"sql-params",label:"仅参数",mode:"sql",action:extras.sqlParams,inputLabel:"JSON 原文",outputLabel:"参数列表",keys:"仅参数 sql bind params",placeholder:'[{"id":1,"title":"示例"}]',sample:'[{"id":1,"title":"华夏经纬网资讯","active":true},{"id":2,"title":"行业公告","active":false}]'}
    ]
  },
  {
    id:"code-format",
    label:"代码格式化",
    category:"格式与结构",
    icon:"format",
    keys:"代码格式化 js javascript html xml css beautify prettify",
    actions:[
      {id:"js-format",label:"JavaScript",mode:"format",action:extras.js,indentable:true,inputLabel:"原文",outputLabel:"JavaScript 结果",keys:"格式化 javascript js beautify",placeholder:"const items=[1,2,3];function run(x){return x*2;}",sample:"const cfg={name:'seitti',retry:3};function fetchPage(p){return p>0?cfg.name+'#'+p:'';}"},
      {id:"html-format",label:"HTML",mode:"format",action:extras.html,indentable:true,inputLabel:"原文",outputLabel:"HTML 结果",keys:"格式化 html beautify",placeholder:"<div class=\"list\"><a href=\"/1\">标题</a></div>",sample:"<section class=\"news\"><ul><li><a href=\"/a\">标题一</a></li><li><a href=\"/b\">标题二</a></li></ul></section>"},
      {id:"xml-format",label:"XML",mode:"format",action:extras.xml,indentable:true,inputLabel:"原文",outputLabel:"XML 结果",keys:"格式化 xml beautify",placeholder:"<feed><item id=\"1\"><title>示例</title></item></feed>",sample:"<feed><item id=\"1\"><title>资讯一</title></item><item id=\"2\"><title>资讯二</title></item></feed>"},
      {id:"css-format",label:"CSS",mode:"format",action:extras.css,indentable:true,inputLabel:"原文",outputLabel:"CSS 结果",keys:"格式化 css beautify",placeholder:".card{display:flex;gap:8px;padding:12px;}",sample:".card{display:flex;gap:8px;padding:12px;border:1px solid #e5e7eb;}"}
    ]
  },
  {
    id:"pairs",
    label:"Header / Cookie",
    category:"格式与结构",
    icon:"header",
    keys:"header cookie 请求头 饼干 http 报文 格式化",
    actions:[
      {id:"header",label:"Header",mode:"header",action:extras.header,domId:"toolMode-header",inputLabel:"Header 原文",outputLabel:"格式化 Header",keys:"header 格式化 请求头 http 报文",placeholder:"Accept: application/json\nUser-Agent: Seitti/0.3\nX-Request-Id: demo",sample:"Accept: application/json\nUser-Agent: Seitti/0.3\nX-Trace-Id: trace-001\nX-Trace-Id: trace-002"},
      {id:"cookie",label:"Cookie",mode:"cookie",action:extras.cookie,domId:"toolMode-cookie",inputLabel:"Cookie 原文",outputLabel:"格式化 Cookie",keys:"cookie 格式化 饼干 请求头",placeholder:"Cookie: name=demo; lang=zh-CN",sample:"Cookie: lang=zh-CN; theme=light; page_size=20"}
    ]
  },
  {
    id:"url",
    label:"URL 工具",
    category:"网络与请求",
    icon:"url",
    keys:"url 网址 链接 分解 编码 解码 参数 query",
    actions:[
      {id:"url-info",label:"分解网址",mode:"url",action:extras.urlInfo,domId:"toolMode-url",inputLabel:"网址原文",outputLabel:"网址解析",keys:"分解网址 url info 解析",placeholder:"https://example.invalid/api?tag=a&tag=b#top",sample:"https://example.invalid/news/search?q=%E8%B5%84%E8%AE%AF&page=1&tag=hot#list"},
      {id:"url-encode",label:"URL 编码",mode:"url",action:"URL · 编码",domId:"toolEntry-url-encode",inputLabel:"原文",outputLabel:"编码结果",keys:"url 编码 percent uri encode",placeholder:"https://example.invalid/search?q=资讯 列表",sample:"https://example.invalid/search?q=资讯 列表&page=1"},
      {id:"url-decode",label:"URL 解码",mode:"url",action:"URL · 解码",domId:"toolEntry-url-decode",inputLabel:"原文",outputLabel:"解码结果",keys:"url 解码 percent uri decode",placeholder:"https%3A%2F%2Fexample.invalid%2F%3Fq%3D%E8%B5%84%E8%AE%AF",sample:"https%3A%2F%2Fexample.invalid%2Fsearch%3Fq%3D%E8%B5%84%E8%AE%AF%20%E5%88%97%E8%A1%A8"},
      {id:"url-query",label:"拆分参数",mode:"url",action:"URL · 参数拆分",inputLabel:"网址原文",outputLabel:"查询参数",keys:"拆分 url 参数 query search params",placeholder:"https://example.invalid/api?tag=a&tag=b&page=1",sample:"https://example.invalid/api?tag=news&tag=hot&page=2&empty="}
    ]
  },
  {
    id:"encoding",
    label:"编码与转义",
    category:"编码与文本",
    icon:"encoding",
    keys:"base64 编码 解码 html 实体 json 转义 去重 逐行",
    actions:[
      {id:"base64-encode",label:"Base64 编码",mode:"encoding",action:"Base64 · UTF-8 编码",domId:"toolMode-encoding",inputLabel:"原文",outputLabel:"Base64 结果",keys:"base64 b64 编码 encode utf8",placeholder:"输入要进行 Base64 编码的文本…",sample:"Seitti 采集工作台"},
      {id:"base64-decode",label:"Base64 解码",mode:"encoding",action:"Base64 · UTF-8 解码",domId:"toolEntry-base64-decode",inputLabel:"原文",outputLabel:"解码结果",keys:"base64 b64 解码 decode utf8",placeholder:"输入 UTF-8 文本的 Base64 字符串…",sample:"U2VpdHRpIOmHh+mbhuW3peS9nOWPsA=="},
      {id:"html-entity",label:"HTML 实体",mode:"encoding",action:extras.entities,inputLabel:"原文",outputLabel:"实体解码结果",keys:"解码 html 实体 entity 转义",placeholder:"&copy; &#20070; &lt;div&gt;",sample:"&copy; 2026 &lt;Seitti&gt; &amp; &#25968;&#25454;&#37319;&#38598;"},
      {id:"json-text",label:"JSON 转义",mode:"encoding",action:extras.jsonText,inputLabel:"原文",outputLabel:"转义解码结果",keys:"解码 json 转义 unicode escape 字符串",placeholder:'"\\u91c7\\u96c6\\n\\u5de5\\u4f5c\\u53f0"',sample:'"\\u91c7\\u96c6\\u5de5\\u4f5c\\u53f0\\nSeitti"'},
      {id:"unique",label:"逐行去重",mode:"encoding",action:"文本 · 去重并移除空行",domId:"toolEntry-unique",inputLabel:"原文",outputLabel:"去重结果",keys:"逐行去重 uniq distinct 空行",placeholder:"每行一条文本，自动去重并移除空行…",sample:"https://example.invalid/1\nhttps://example.invalid/2\n\nhttps://example.invalid/1\nhttps://example.invalid/3"}
    ]
  },
  {
    id:"diff",
    label:"文本对比",
    category:"编码与文本",
    icon:"diff",
    keys:"文本对比 diff patch compare 比较 差异",
    actions:[
      {id:"diff",label:"逐行对比",mode:"diff",action:extras.diff,domId:"toolMode-diff",inputLabel:"原文本",outputLabel:"差异结果",keys:"文本对比 diff compare",placeholder:"粘贴原文本…",sample:"title: 资讯列表\npage: 1\nlimit: 20\ntimeout: 10s",sampleAfter:"title: 资讯列表\npage: 1\nlimit: 50\ntimeout: 15s"}
    ]
  },
  {
    id:"time",
    label:"时间转换",
    category:"编码与文本",
    icon:"time",
    keys:"时间戳 日期 unix epoch iso 8601 毫秒",
    actions:[
      {id:"time",label:"综合解析",mode:"time",action:extras.time,domId:"toolMode-time",inputLabel:"原文",outputLabel:"解析结果",keys:"转换日期 时间戳 unix epoch iso",placeholder:"1700000000000 或 2026-12-23T12:00:00+08:00",sample:"1766462400000"},
      {id:"unix-iso",label:"时间戳转 ISO",mode:"time",action:"Unix 时间 → ISO 8601",domId:"toolEntry-unix-iso",inputLabel:"时间戳",outputLabel:"ISO 8601",keys:"时间戳转 iso unix timestamp",placeholder:"输入秒或毫秒级 Unix 时间戳…",sample:"1766462400"},
      {id:"date-ms",label:"日期转毫秒",mode:"time",action:"日期 → 毫秒时间戳",domId:"toolEntry-date-ms",inputLabel:"日期 / 时间",outputLabel:"毫秒时间戳",keys:"日期转毫秒 iso timestamp",placeholder:"2026-12-23T12:00:00+08:00",sample:"2026-12-23T12:00:00+08:00"}
    ]
  },
  {
    id:"hash",
    label:"文本摘要",
    category:"编码与文本",
    icon:"hash",
    keys:"sha256 sha512 哈希 摘要 digest hash",
    actions:[
      {id:"sha256",label:"SHA-256",mode:"hash",action:extras.hex,domId:"toolMode-hash",inputLabel:"原文",outputLabel:"SHA-256 摘要",keys:"sha256 哈希 摘要",placeholder:"输入要计算 SHA-256 摘要的文本…",sample:"Seitti local digest sample"},
      {id:"sha512",label:"SHA-512",mode:"hash",action:extras.sha512,inputLabel:"原文",outputLabel:"SHA-512 摘要",keys:"sha512 哈希 摘要",placeholder:"输入要计算 SHA-512 摘要的文本…",sample:"Seitti local digest sample"}
    ]
  }
];

export type CoreToolId=typeof coreTools[number]["id"];

export function findCoreSelection(mode:ModeId,action:string){
  const target=action||modes[mode].primary;
  for(const core of coreTools){
    const found=core.actions.find(item=>item.mode===mode&&item.action===target);
    if(found)return {core,sub:found};
  }
  for(const core of coreTools){
    const found=core.actions.find(item=>item.mode===mode);
    if(found)return {core,sub:found};
  }
  return {core:coreTools[0]!,sub:coreTools[0]!.actions[0]!};
}

export const modeIcons:Record<ModeId,string>={
  format:"M8 4H6a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-2",
  header:"M4 6h16M4 12h16M4 18h10",
  cookie:"M12 3a9 9 0 1 0 9 9 4.5 4.5 0 0 1-5-5 4.5 4.5 0 0 1-4-4zM8.5 10.5v.1M10.5 15.5v.1M14.5 13.5v.1",
  dict:"M7 8l-4 4 4 4M17 8l4 4-4 4M13.5 5l-3 14",
  requests:"M13 2L4 14h7l-1 8 9-12h-7z",
  feapder:"M12 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 12v8M5 8l4.5 2M19 8l-4.5 2M4 14h5.5M14.5 14H20M6 19l4-3M18 19l-4-3",
  sql:"M4 6c0 1.7 3.6 3 8 3s8-1.3 8-3-3.6-3-8-3-8 1.3-8 3zm0 6c0 1.7 3.6 3 8 3s8-1.3 8-3M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6",
  url:"M10 13a5 5 0 0 0 7.5.5l2.5-2.5a5 5 0 0 0-7.1-7.1L11.4 5.4M14 11a5 5 0 0 0-7.5-.5L4 13a5 5 0 0 0 7.1 7.1l1.5-1.5",
  diff:"M12 3v18M4 7h5M4 12h5M6.5 9.5v5M15 12h5M15 17h5",
  encoding:"M4 7V5h16v2M9 5v14M15 11l4 4-4 4",
  time:"M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3.5 2",
  hash:"M4 9h16M4 15h16M10 3L8 21M16 3l-2 18"
};

export function modeSvg(id:ModeId){
  const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),path=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
  svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");
  svg.setAttribute("stroke-width","1.75");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");
  path.setAttribute("d",modeIcons[id]);svg.append(path);return svg;
}

function iconSvg(d:string,filled=false){
  const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),path=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
  svg.setAttribute("fill",filled?"currentColor":"none");svg.setAttribute("stroke","currentColor");
  svg.setAttribute("stroke-width","1.75");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");
  path.setAttribute("d",d);svg.append(path);return svg;
}

const SEARCH_ICON_D="M21 21l-4.35-4.35M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15z";
const STAR_ICON_D="M12 2.75l2.85 5.77 6.37.93-4.61 4.49 1.09 6.35L12 17.3l-5.7 2.99 1.09-6.35-4.61-4.49 6.37-.93L12 2.75z";
const PIN_STORAGE_KEY="opensilk:toolbox-pinned:v1";
const VALID_CORE_IDS=new Set(coreTools.map(t=>t.id));

function loadPinnedIds():Set<string>{
  const fallback=new Set(coreTools.filter(t=>t.defaultPinned).map(t=>t.id));
  try{
    const raw=window.localStorage.getItem(PIN_STORAGE_KEY);
    if(!raw)return fallback;
    const parsed=JSON.parse(raw);
    if(!Array.isArray(parsed))return fallback;
    return new Set(parsed.filter((id):id is string=>typeof id==="string"&&VALID_CORE_IDS.has(id)));
  }catch{
    return fallback;
  }
}
function savePinnedIds(pinned:Set<string>){
  try{
    window.localStorage.setItem(PIN_STORAGE_KEY,JSON.stringify([...pinned]));
  }catch{}
}

const BRACE_ICON_D="M9 4H8a2 2 0 0 0-2 2v3.1c0 1.2-.7 2-2 2.9 1.3.9 2 1.7 2 2.9V18a2 2 0 0 0 2 2h1M15 4h1a2 2 0 0 1 2 2v3.1c0 1.2.7 2 2 2.9-1.3.9-2 1.7-2 2.9V18a2 2 0 0 1-2 2h-1";
const CHEVRON_ICON_D="M6 9l6 6 6-6";

function strokeSvg(d:string,width=1.75){
  const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),path=document.createElementNS(ns,"path");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
  svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");
  svg.setAttribute("stroke-width",String(width));svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");
  path.setAttribute("d",d);svg.append(path);return svg;
}

export type CatalogHooks={onOpen?:()=>void;onReselect?:()=>void};
export type CatalogController={
  nav:HTMLElement;
  trigger:HTMLButtonElement;
  open:(focusSearch?:boolean)=>void;
  close:(restoreFocus?:boolean)=>void;
  toggle:()=>void;
  isOpen:()=>boolean;
  focusSearch:()=>void;
  active:(mode:ModeId,action:string)=>{core:CoreToolSpec;sub:CoreSubAction};
};

export function makeCatalog(select:(mode:ModeId,action:string)=>void,hooks?:CatalogHooks):CatalogController{
  const nav=document.createElement("nav"),searchWrap=document.createElement("div");
  const search=document.createElement("input"),kbd=document.createElement("kbd"),list=document.createElement("div"),empty=document.createElement("p");
  nav.id="toolNavigator";nav.className="toolMenu";nav.setAttribute("role","dialog");nav.setAttribute("aria-modal","false");
  nav.setAttribute("aria-label","工具分类");nav.hidden=true;
  searchWrap.className="toolSearchWrap";
  const searchIcon=iconSvg(SEARCH_ICON_D);searchIcon.classList.add("toolSearchIcon");
  search.type="search";search.id="toolSearch";search.placeholder="搜索工具…";search.setAttribute("aria-label","搜索工具");search.autocomplete="off";
  kbd.className="toolSearchKbd";kbd.textContent="/";kbd.setAttribute("aria-hidden","true");
  searchWrap.append(searchIcon,search,kbd);
  list.id="toolNavList";empty.id="toolNavEmpty";empty.textContent="没找到匹配的工具";empty.setAttribute("role","status");empty.hidden=true;
  nav.append(searchWrap,list);

  const trigger=document.createElement("button");
  trigger.type="button";trigger.id="toolMenuTrigger";trigger.className="toolTitleTrigger";
  trigger.setAttribute("aria-haspopup","dialog");trigger.setAttribute("aria-expanded","false");trigger.setAttribute("aria-controls","toolNavigator");
  trigger.title="切换工具 · 按 / 搜索";
  const brace=strokeSvg(BRACE_ICON_D,2);brace.classList.add("toolBraceIcon");
  const title=document.createElement("span");
  title.id="toolWorkspaceTitle";title.className="toolWorkspaceTitle";title.textContent=coreTools[0]!.label;
  const chevron=strokeSvg(CHEVRON_ICON_D,1.9);chevron.classList.add("toolChevron");
  trigger.append(brace,title,chevron);

  const pinned=loadPinnedIds();
  let activeCoreId=coreTools[0]!.id;
  let isOpen=false;
  const rowByCore=new Map<string,{row:HTMLDivElement;btn:HTMLButtonElement;pin:HTMLButtonElement;core:CoreToolSpec;matchedAction?:CoreSubAction}>();

  const pinnedSection=document.createElement("section");
  pinnedSection.className="toolNavSection toolNavPinned";
  const pinnedHead=document.createElement("div");
  pinnedHead.className="toolNavGroupTitle";
  const pinnedStar=iconSvg(STAR_ICON_D);pinnedStar.classList.add("toolNavGroupIcon");
  const pinnedTitle=document.createElement("span");pinnedTitle.textContent="常用固定";
  pinnedHead.append(pinnedStar,pinnedTitle);
  const pinnedItems=document.createElement("div");pinnedItems.className="toolNavItems";
  pinnedSection.append(pinnedHead,pinnedItems);

  const categorySections=CORE_CATEGORIES.map(category=>{
    const sec=document.createElement("section");
    sec.className="toolNavSection";
    const head=document.createElement("div");
    head.className="toolNavGroupTitle";
    head.textContent=category;
    const items=document.createElement("div");items.className="toolNavItems";
    sec.append(head,items);
    return {category,sec,items};
  });
  const sectionByCategory=new Map(categorySections.map(s=>[s.category,s]));

  list.append(pinnedSection,...categorySections.map(s=>s.sec),empty);

  for(const core of coreTools){
    const row=document.createElement("div");
    row.className="toolNavItem";
    const btn=document.createElement("button");
    btn.type="button";
    btn.id="toolCore-"+core.id;
    btn.className="toolNavButton";
    btn.setAttribute("aria-pressed","false");
    const icon=modeSvg(core.icon);icon.classList.add("toolNavIcon");
    const label=document.createElement("span");label.className="toolNavLabel";label.textContent=core.label;
    btn.append(icon,label);
    btn.onclick=()=>{
      const entry=rowByCore.get(core.id);
      if(!entry)return;
      if(core.id===activeCoreId&&!entry.matchedAction){
        // Re-selecting the current core without an explicit sub-action search is
        // a no-op: keep the actual sub-action, input/output and stale flags.
        setOpen(false);
        hooks?.onReselect?.();
        return;
      }
      const target=entry.matchedAction??core.actions[0]!;
      setOpen(false);
      select(target.mode,target.action);
    };

    const pin=document.createElement("button");
    pin.type="button";
    pin.className="toolPinBtn";
    pin.onclick=event=>{
      event.stopPropagation();
      if(pinned.has(core.id))pinned.delete(core.id);
      else pinned.add(core.id);
      savePinnedIds(pinned);
      const refocus=document.activeElement===pin;
      layoutSections();
      filter();
      if(refocus)rowByCore.get(core.id)?.pin.focus();
    };
    row.append(btn,pin);
    rowByCore.set(core.id,{row,btn,pin,core});
  }

  function syncPinButton(id:string){
    const entry=rowByCore.get(id)!;
    const isPinned=pinned.has(id);
    entry.pin.setAttribute("aria-pressed",String(isPinned));
    const tip=isPinned?"取消固定":"固定到常用";
    entry.pin.setAttribute("aria-label",tip);
    entry.pin.title=tip;
    entry.pin.classList.toggle("is-pinned",isPinned);
    entry.pin.replaceChildren(iconSvg(STAR_ICON_D,isPinned));
  }

  function layoutSections(){
    pinnedItems.replaceChildren();
    for(const s of categorySections)s.items.replaceChildren();
    for(const core of coreTools){
      syncPinButton(core.id);
      const {row}=rowByCore.get(core.id)!;
      if(pinned.has(core.id))pinnedItems.append(row);
      else sectionByCategory.get(core.category)!.items.append(row);
    }
    pinnedSection.hidden=pinnedItems.childElementCount===0;
    for(const s of categorySections)s.sec.hidden=s.items.childElementCount===0;
  }

  function filter(){
    const q=search.value.slice(0,160).normalize("NFKC").trim().toLowerCase();
    const words=q?q.split(/\s+/):[];
    kbd.hidden=!!q;
    let total=0;
    for(const core of coreTools){
      const item=rowByCore.get(core.id)!;
      item.matchedAction=undefined;
      if(!q){
        item.row.hidden=false;
        total++;
        continue;
      }
      const subMatch=core.actions.find(sub=>{
        const subKey=[core.label,sub.label,sub.keys,sub.mode,sub.action].join(" ").normalize("NFKC").toLowerCase();
        return words.every(word=>subKey.includes(word));
      });
      const coreKey=[core.category,core.label,core.keys,...core.actions.map(s=>s.label+" "+s.keys+" "+s.action+" "+commandModes[s.mode])].join(" ").normalize("NFKC").toLowerCase();
      const visible=!!subMatch||words.every(word=>coreKey.includes(word));
      item.row.hidden=!visible;
      if(subMatch)item.matchedAction=subMatch;
      if(visible)total++;
    }
    pinnedSection.hidden=[...pinnedItems.children].every(c=>(c as HTMLElement).hidden);
    for(const s of categorySections){
      s.sec.hidden=[...s.items.children].every(c=>(c as HTMLElement).hidden);
    }
    empty.hidden=!!total;
  }

  function visibleButtons(){
    return [...nav.querySelectorAll<HTMLButtonElement>(".toolNavButton")].filter(btn=>{
      const item=btn.closest<HTMLElement>(".toolNavItem");
      const sec=btn.closest<HTMLElement>(".toolNavSection");
      return !!item&&!item.hidden&&!!sec&&!sec.hidden;
    });
  }

  function focusSearchInput(){
    search.focus();
    search.select();
  }

  function setOpen(next:boolean,opts:{focus?:boolean;restore?:boolean}={}){
    if(next===isOpen){
      if(next&&opts.focus)focusSearchInput();
      return;
    }
    isOpen=next;
    nav.hidden=!next;
    trigger.setAttribute("aria-expanded",String(next));
    trigger.classList.toggle("is-open",next);
    if(next){
      if(search.value){search.value="";filter()}
      hooks?.onOpen?.();
      if(opts.focus!==false)focusSearchInput();
    }else if(opts.restore){
      trigger.focus();
    }
  }

  const close=(restoreFocus=true)=>{
    if(isOpen)setOpen(false,{restore:restoreFocus});
    else if(restoreFocus&&nav.contains(document.activeElement))trigger.focus();
  };

  const onDocDown=(event:Event)=>{
    if(!isOpen)return;
    const target=event.target as Node|null;
    if(!target)return;
    if(nav.contains(target)||trigger.contains(target))return;
    setOpen(false,{restore:true});
  };
  const onDocKey=(event:KeyboardEvent)=>{
    if(!isOpen||event.key!=="Escape"||event.isComposing)return;
    if(nav.contains(event.target as Node))return;
    event.preventDefault();event.stopPropagation();
    setOpen(false,{restore:true});
  };
  document.addEventListener("pointerdown",onDocDown,true);
  document.addEventListener("mousedown",onDocDown,true);
  document.addEventListener("keydown",onDocKey,true);

  trigger.addEventListener("click",()=>{
    const next=!isOpen;
    setOpen(next,{focus:next,restore:!next});
  });

  nav.addEventListener("keydown",event=>{
    if(event.key==="Escape"&&!event.isComposing){
      event.preventDefault();event.stopPropagation();
      if(event.target===search&&search.value){search.value="";filter();focusSearchInput();return}
      setOpen(false,{restore:true});
      return;
    }
    const target=event.target as HTMLElement|null;
    const btn=target?.closest?.<HTMLButtonElement>(".toolNavButton");
    if(!btn||!nav.contains(btn))return;
    if(event.key==="ArrowDown"||event.key==="ArrowUp"||event.key==="Home"||event.key==="End"){
      const buttons=visibleButtons();
      if(!buttons.length)return;
      let index=buttons.indexOf(btn);
      if(event.key==="ArrowDown")index=(index+1)%buttons.length;
      else if(event.key==="ArrowUp")index=(index-1+buttons.length)%buttons.length;
      else if(event.key==="Home")index=0;
      else index=buttons.length-1;
      event.preventDefault();
      buttons[Math.max(0,index)]!.focus();
    }
  });

  nav.addEventListener("focusout",event=>{
    if(!isOpen)return;
    const next=(event as FocusEvent).relatedTarget as Node|null;
    if(next&&!nav.contains(next)&&!trigger.contains(next))setOpen(false);
  });

  layoutSections();
  search.addEventListener("input",filter);
  search.addEventListener("keydown",event=>{
    if(event.key==="Enter"&&search.value.trim()&&!event.isComposing&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.shiftKey){
      const first=visibleButtons()[0];
      if(first){event.preventDefault();first.click()}
    }
    if(event.key==="ArrowDown"){
      const first=visibleButtons()[0];
      if(first){event.preventDefault();first.focus()}
    }
  });

  return {
    nav,
    trigger,
    open:(focus=true)=>setOpen(true,{focus}),
    close,
    toggle:()=>{const next=!isOpen;setOpen(next,{focus:next})},
    isOpen:()=>isOpen,
    focusSearch:()=>setOpen(true,{focus:true}),
    active:(mode:ModeId,action:string)=>{
      const sel=findCoreSelection(mode,action);
      activeCoreId=sel.core.id;
      title.textContent=sel.core.label;
      rowByCore.forEach(({btn,row},id)=>{
        const on=id===activeCoreId;
        btn.setAttribute("aria-pressed",String(on));
        row.classList.toggle("is-active",on);
      });
      return sel;
    }
  };
}