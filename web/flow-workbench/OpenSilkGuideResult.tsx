import {useEffect,useRef,useState} from 'react'
import {ResourceReader} from './ResourceReader'
// An explicitly requested search result, not a new navigation item or a personal bookmark.
export function isOpenSilkGuideQuery(text:string){
 const q=text.normalize('NFKC').trim().toLowerCase().replace(/[\s·_-]+/g,'')
 return ['教程','帮助','入门教程','采集教程','使用教程','新手教程','首次采集','seitti教程','seitti帮助','seitti使用教程','seitti上手','seittijson教程','opensilk教程','opensilk帮助','opensilk使用教程','opensilk上手','opensilkjson教程'].includes(q)
}
const guide=`# 从小样到第一次正式采集

## 1. 先核对要收的内容
对已授权的普通本机静态 HTML 列表，在新建任务中录入页面地址，进入规则工作台。选择「智能识别」，逐个核对候选列表的字段与样本。候选不合适时，用「没有所需的数据，手动选择」在已经取得的样本中选择行和列；手选不会再请求网站。

## 2. 保存和开始是两件事
「保存」只记录规则。「采集」或「保存并准备采集」打开启动窗口。核对发布方编号、授权范围、页数和引擎，先建立运行草稿；只有「确认开始采集」才会读取目标。普通静态文字列表可用 Scrapy；按可见行逐屏读取时选标准 Playwright。未明确选择下一页时，仅采当前页。

## 3. 核对结果再导出
启动窗口显示已经完成的页数和行数。「查看已落库数据」按设置的列顺序展示前十行；「在数据中心打开」用于完整核对和导出。后续页超时时，已完成的页会保留，失败页不算成功。不要用页面上显示的预计条数代替实际落库行数。

## 4. 读取公开 JSON
静态 JSON 可填同一发布方的本机 .json 地址，或明确的 /api/ 读取地址。顶层是数组时「记录数组位置」留空；对象里的数组可填 /data/items。按需要增减输出列，例如列名“标题”、行内路径 /title。发布方必须在公开清单中声明该路径和字段。这里只处理普通 GET 和明确的数字分页参数，不执行 JSONP，不发送自定义请求头。

## 5. 如果没有结果
优先查看状态和失败原因。字段缺失、选择器不唯一或发布方没有授权时，不会自动更换访问方式。先回到规则工作台核对小样、定位和范围；不要把一次异常的空结果当成整项采集已经完成。`
export function OpenSilkGuideResult(){
 const [open,S]=useState(false),button=useRef<HTMLButtonElement>(null),back=useRef<HTMLButtonElement>(null)
 useEffect(()=>{if(open)back.current?.focus({preventScroll:true})},[open])
 return <section className="resource-reading" aria-label="Seitti 内置使用教程">{!open?<button ref={button} type="button" className="resource-result" onClick={()=>S(true)}><strong>Seitti 使用教程</strong><small>本地指南 · 小样、正式启动、数据导出与 JSON</small></button>:<><button ref={back} type="button" onClick={()=>{S(false);requestAnimationFrame(()=>button.current?.focus())}}>返回搜索结果</button><ResourceReader body={guide} format="md" line={null} match="" openWeb={()=>{}}/></>}</section>
}
