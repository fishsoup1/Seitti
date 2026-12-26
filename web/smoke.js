import {checkFlowV2} from './flow-workbench/smoke';

// --self-test uses the *same* application WebView, isolated workspace and internal demo.
export async function smoke({$,by,rail,grip,palette,query,matches,boot,finishTest}) {
  const expect=(x,s)=>{if(!x)throw Error(s)};
  const started=performance.now();
  const delay=()=>new Promise(resolve=>{
    const channel=new MessageChannel();
    channel.port1.onmessage=()=>{channel.port1.close();channel.port2.close();resolve()};
    channel.port2.postMessage("");
  });
  let step="startup";
  const wait=async (fn,timeout=22000)=>{
    if(fn())return;
    await new Promise((resolve,reject)=>{
      function done(err){
        observer.disconnect();clearTimeout(timer);clearInterval(poll);
        if(err)reject(err);else resolve();
      }
      const check=()=>{try{if(fn())done()}catch(e){done(e)}};
      const observer=new MutationObserver(check);
      observer.observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
      const poll=setInterval(check,60);
      const timer=setTimeout(()=>done(Error('timeout '+step+' '+($('toast')?.textContent||''))),timeout);
      check();
    });
  };
  try{
    await wait(()=>document.body.dataset.bootReady==='1');
    if(boot.testStage===2){
      step='flow-v2-reopen';
      const flowV2=await checkFlowV2({$,expect,wait,delay,boot});
      await finishTest({ok:true,stage:2,reopened:true,flowV2,ms:Math.round(performance.now()-started)});
      return;
    }

    step='shell-navigation';
    const shortcut=(key,ctrlKey=true,node=document)=>node.dispatchEvent(
      new KeyboardEvent('keydown',{key,ctrlKey,cancelable:true,bubbles:true})
    );
    expect(
      $('modeSmart') && $('modeClassic') && $('smartNavPanel') && $('sidebarLinks') && $('sidebarBottomDock'),
      'dual-mode sidebar panels and T3 footer dock present'
    );
    expect(
      by('#smartNavPanel > button').length===0,
      'smart panel has no duplicate create button; 新建对话 is the sole AI entry'
    );
    expect(
      by('#sidebarLinks button').map(b=>b.id).join('|')==='toTasks|toTemplates|toDataCenter|toResources|toTools',
      'global menu contains tasks, data center, 资料速查 and toolbox'
    );
    expect(
      by('#sidebarBottomDock button').map(b=>b.id).join('|')==='toSystem|toUsage',
      'bottom dock contains settings and usage'
    );
    expect(!$('env')&&!$('aboutButton')&&!$('new')&&!$('toAiCollect'),'legacy duplicate entries removed from sidebar');
    expect(!$('studio') && !$('toStudio') && !$('workflowTopbar'), 'legacy studio completely removed');
    expect($('sidebar').querySelectorAll('[style]').length===0, 'sidebar zero inline styles');
    $('modeClassic').click();
    expect($('smartNavPanel').hidden, 'switching to classic mode hides recent sessions');
    $('modeSmart').click();
    expect(!$('smartNavPanel').hidden, 'switching back to smart mode shows recent sessions');
    shortcut('b');
    expect(rail.offsetWidth===56&&$('collapse').getAttribute('aria-expanded')==='false','collapse keeps the icon sidebar');
    $('collapse').click();
    expect(rail.offsetWidth>56,'expand');
    shortcut('ArrowRight',false,grip);
    expect(rail.offsetWidth<=324,'resize');
    shortcut('Home',false,grip);expect(!document.body.style.getPropertyValue('--rail'),'restore width');
    $('toSystem').click();
    $('settingsEnvTab').click();
    expect(!$('system').hidden && !$('settingsEnvSection').hidden,'settings rail opens environment section');
    $('systemBack').click();
    await wait(()=>$('system').hidden);
    expect($('system').hidden,'systemBack returns from environment settings');
    shortcut('F1',false);
    expect($('about').open&&$('about').textContent.includes('Copyright 2026 Vetta')
      &&$('about').textContent.includes('TERMS AND CONDITIONS'),'embedded notice');
    $('dismissAbout').click();

    step='palette';
    shortcut('k');expect(palette.open,'search');
    query.value='not-present';query.dispatchEvent(new Event('input'));
    expect(matches.querySelectorAll('button').length===0,'search empty');
    query.value='工具';query.dispatchEvent(new Event('input'));
    shortcut('Enter',false,query);
    expect(!$('tools').hidden&&!palette.open,'quick switch to tools');

    step='toolbox';
    const input=$('toolIn'),output=$('toolOut');
    function paste(text){input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}))}
    const ensureClickable=(el,label)=>{
      expect(!!el,label+' exists');
      expect(!el.disabled&&!el.hidden&&!el.closest('[hidden]'),label+' enabled');
      const style=getComputedStyle(el);
      expect(style.display!=='none'&&style.visibility!=='hidden'&&style.pointerEvents!=='none',label+' visible');
      const rect=el.getBoundingClientRect();
      expect(rect.width>0&&rect.height>0,label+' has layout box');
      return el;
    };
    const toolRoutes=[
      ['JSON 处理','格式化'],['JSON 处理','压缩'],['JSON 处理','JSONL'],['JSON 处理','转数组'],
      ['URL 工具','URL 编码'],['URL 工具','URL 解码'],['URL 工具','分解网址'],
      ['编码与转义','Base64 编码'],['编码与转义','Base64 解码'],['编码与转义','逐行去重'],
      ['时间转换','时间戳转 ISO'],['时间转换','日期转毫秒']
    ];
    const toolButton=(coreLabel,subLabel)=>{
      const core=[...$('toolNavigator').querySelectorAll('.toolNavButton')]
        .find(b=>(b.querySelector('.toolNavLabel')?.textContent??'').trim()===coreLabel);
      ensureClickable(core,'missing toolbox core '+coreLabel);
      core.click();
      const sub=[...($('toolModeSeg')?.querySelectorAll('.toolSegBtn')??[])]
        .find(b=>(b.textContent??'').trim()===subLabel);
      ensureClickable(sub,'missing toolbox action '+coreLabel+' / '+subLabel);
      sub.click();
    };
    const selectedToolAction=()=>($('toolModeSeg')?.querySelector('.toolSegBtn[aria-selected="true"]')?.textContent??'').trim();
    function setTool(i){
      const route=toolRoutes[i];
      if(!route)throw Error('missing tool route '+i);
      toolButton(route[0],route[1]);
    }
    for (const [index,raw,want] of [
      [0,'{"k":"v"}','"k": "v"'],[1,'{ "k": 1 }','{"k":1}'],[2,"[1,2]","1\n2"],[3,"1\n2","  2"],
      [4,"a b","a%20b"],[5,"a%20b","a b"],[6,"https://example.invalid/?k=v",'"v"'],
      [7,"中文","5Lit5paH"],[8,"5Lit5paH","中文"],[9,"a\na\n\nb","a\nb"],[10,"0","1970-01-01T00:"],[11,"1970-01-01T00:00:01Z","1000"]]){
      setTool(index);paste(raw);shortcut('Enter',true,input);
      expect(output.value.includes(want),'converter '+index);
    }
    setTool(0);$('toolClear').click();paste('[{"sku":1},{"sku":2}]');
    expect(!output.value&&$('toolWorkspaceTitle').textContent==='JSON 处理'&&selectedToolAction()==='格式化','explicit tool wait');
    setTool(2);shortcut('Enter',true,input);
    const valid=output.value;
    expect(valid==='{"sku":1}\n{"sku":2}','array to jsonl');
    paste('{"sku":1}\n{bad');shortcut('Enter',true,input);
    const staleStatus=$('toolStatus');
    expect(output.value===valid&&staleStatus.classList.contains('tool-error')&&
      staleStatus.textContent.includes('JSON 格式')&&staleStatus.textContent.includes('上次结果')&&
      $('toolCopy').disabled&&$('swap').disabled,'stale output guard');
    $('finder').click();query.value='＞ ＪＳＯＮ 格式化';query.dispatchEvent(new Event('input'));
    expect(matches.querySelector('button.picked')?.dataset.finderId==='tool:json-pretty','find exact toolbox action');
    shortcut('Enter',false,query);
    expect(!$('tools').hidden&&document.activeElement===input&&!output.value,'open action without conversion');
    paste('{"large":9223372036854775807,"decimal":0.1234567890123456789}');
    shortcut('Enter',true,input);
    expect(output.value.includes('9223372036854775807')&&output.value.includes('0.1234567890123456789'),'lossless toolbox');

    step='task-center';
    const taskHost=$('flowV2');
    $('toTasks').click();
    await wait(()=>taskHost?.querySelector('[aria-label="多任务管理与新建任务向导"]'));
    const taskCenter=taskHost.querySelector('[aria-label="多任务管理与新建任务向导"]');
    await wait(()=>taskCenter.querySelector('.tc-toolbar'));
    expect(!!taskCenter.querySelector('.tc-seg-track [data-active="true"]'),'task center status segments present');
    expect(!!taskCenter.querySelector('select[aria-label="按任务组筛选"]'),'task center group select present');
    expect(!!taskCenter.querySelector('.tc-search-box input[aria-label="搜索任务名称或网址"]'),'task center search present');
    expect(!!taskCenter.querySelector('.tc-view-switch [aria-label="卡片视图"]')&&!!taskCenter.querySelector('.tc-view-switch [aria-label="列表视图"]'),'task center grid/list switch present');
    expect(!!taskCenter.querySelector('.tc-pager'),'task center pager present');
    let libraryState='empty';
    const importButton=ensureClickable(taskCenter.querySelector('button.tc-new-btn'),'task center import code button');
    expect((importButton.textContent??'').trim()==='导入代码','import code button label');
    expect(taskHost.querySelectorAll('[style]').length===0,'task center zero inline styles');
    importButton.click();
    await wait(()=>taskHost.querySelector('[role="dialog"][aria-label="导入代码"]'));
    const importDialog=taskHost.querySelector('[role="dialog"][aria-label="导入代码"]');
    expect(!!importDialog,'import code dialog opened from task center');
    expect(taskHost.querySelectorAll('[style]').length===0,'import dialog zero inline styles');
    ensureClickable(importDialog.querySelector('button[aria-label="关闭导入代码"]'),'import code dialog close').click();
    await wait(()=>!taskHost.querySelector('[role="dialog"][aria-label="导入代码"]'));
    $('toTasks').click();
    await wait(()=>taskHost.querySelector('[aria-label="多任务管理与新建任务向导"]'));
    await delay();await delay();
    libraryState=taskHost.querySelectorAll('.tc-card-code').length>0?'existing':'empty';

    step='flow-v2-full';
    const flowV2=await checkFlowV2({$,expect,wait,delay,boot});
    await finishTest({ok:true,stage:1,tools:12,sidebar:true,palette:true,notice:true,
      taskCenter:{toolbar:true,segments:true,groupSelect:true,search:true,viewSwitch:true,pager:true,
        importButton:true,importDialog:true,libraryState},flowV2,ms:Math.round(performance.now()-started)});
  }catch(e){await finishTest({ok:false,step,error:String(e)})}
}
