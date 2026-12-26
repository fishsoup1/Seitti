
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {restorePalette,pinEntry,visitEntry,visibleEntries} from '../web/palette-model.ts'
const entries=[
 {id:'page:tasks',label:'项目任务',detail:'页面',kind:'page',keys:'spider task'},
 {id:'workflow:books',label:'图书采集',detail:'工作流',kind:'workflow'},
 {id:'task:example',label:'本地书店',detail:'项目任务 · local_books',kind:'task'},
 {id:'example:html',label:'图书示例',detail:'本地示例',kind:'example'},
 {id:'tool:json-pretty',label:'格式化 JSON',detail:'开发工具箱',kind:'tool',keys:'json beautify'},
 {id:'tool:js-format',label:'格式化 JavaScript',detail:'开发工具箱',kind:'tool',keys:'js beautify'},
]
test('快捷范围过滤、本地 Spider 名、多词和全角输入',()=>{
 const s=restorePalette(null);
 assert.deepEqual(visibleEntries(entries,'＠ＬＯＣＡＬ＿ＢＯＯＫＳ',s).map(e=>e.id),['task:example']);
 assert.deepEqual(visibleEntries(entries,'@图书',s).map(e=>e.id),['workflow:books']);
 assert.deepEqual(visibleEntries(entries,'/spider',s).map(e=>e.id),['page:tasks']);
 assert.deepEqual(visibleEntries(entries,'本地 local_books',s).map(e=>e.id),['task:example']);
});
test('固定与最近顺序可恢复，未知 ID、任意 URL、配置字段不进入状态',()=>{
 let s=restorePalette('{"pinned":["task:deleted","https://example.invalid","task:deleted"],"recent":["workflow:books"],"query":"private"}');
 s=pinEntry(s,'task:example');
 s=visitEntry(s,'example:html');
 assert.deepEqual(restorePalette(JSON.stringify(s)),s);
 assert.deepEqual(visibleEntries(entries,'',s).map(e=>e.id),['task:example','example:html','workflow:books','page:tasks']);
 assert.deepEqual(pinEntry(s,'https://example.invalid'),s);
 assert.deepEqual(visibleEntries(entries,'@',pinEntry(s,'task:example')).map(e=>e.id),['workflow:books','task:example']);
 assert.deepEqual(Object.keys(s).sort(),['pinned','recent']);
});
test('工具可以按操作直达，默认不挤占搜索列表，仅保存固定的工具 ID',()=>{
 const s=restorePalette(null);
 const ids=(query,state=s)=>visibleEntries(entries,query,state).map(e=>e.id);
 assert.deepEqual(ids('＞ ＪＳ beautify'),['tool:js-format']);
 assert.deepEqual(ids('格式化 JSON'),['tool:json-pretty']);
 assert.deepEqual(ids('/json'),[]);
 assert.deepEqual(ids('@beautify'),[]);
 assert.ok(!ids('').includes('tool:js-format'));
 assert.ok(ids('',pinEntry(s,'tool:js-format')).includes('tool:js-format'));
});
test('列表有上限且精准名称优先，空结果不产生动作',()=>{
 const large=Array.from({length:80},(_,i)=>({id:'task:'+i,label:'JOB '+i,detail:'Spider',kind:'task'}));
 const s=pinEntry(restorePalette('not json'),'task:1');
 assert.equal(visibleEntries(large,'',s).length,60);
 assert.equal(visibleEntries(large,'JOB 19',s)[0].id,'task:19');
 assert.deepEqual(visibleEntries(large,'run arbitrary shell',s),[]);
});
