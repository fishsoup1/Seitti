(async function resourceAcceptance() {
  const pause = ms => new Promise(res => setTimeout(res, ms));
  const wait = async (f, label) => {
    for (let i = 0; i < 140; i++) { const value = f(); if (value) return value; await pause(50); }
    throw Error(label);
  };
  const q = s => document.querySelector(s);
  const cmd = request => window.__TAURI_INTERNALS__.invoke('resource_library', {request});
  const input = (action, x, y) => window.__TAURI_INTERNALS__.invoke('resource_trial_input', {action,x,y});
  const check = (ok, text) => { if (!ok) throw Error(text); };
  const fill = (el, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, text);
    el.dispatchEvent(new Event('input', {bubbles: true}));
  };
  let result = 'OK';
  try {
    const nav = await wait(()=>q('#toResources'), 'no sidebar');
    check(nav.title === '资料速查', 'old sidebar name');
    const oldSelenium = await cmd({action:'save_link', category:'opensource', title:'Personal Selenium wait notes',
      url:'https://www.selenium.dev/documentation/webdriver/waits/', tags:'old personal bookmark', summary:'Keep this exact URL'});
    await cmd({action:'save_link', category:'crawler', title:'Personal Crawlee notes',
      url:'https://crawlee.dev/', tags:'isolated fixture', summary:'Keep preexisting bookmark'});
    nav.click();

    const catalog = await wait(()=>q('.resource-catalog'), 'offline catalog did not mount');
    check(catalog.querySelectorAll('.resource-card').length === 117, 'expected 117 bundled cards');
    check(catalog.querySelectorAll('.resource-card-footer .resource-site-link:not(.resource-primary)').length === 117,
      'missing lightweight direct links');
    check(catalog.querySelectorAll('.resource-card-head .resource-bookmark').length === 117, 'missing corner bookmarks');
    check(q('.resource-header h1').textContent === '资料速查', 'the section title should not repeat the app brand');
    check(catalog.querySelectorAll('.resource-group-title').length === 11, 'all purpose groups should be present');
    const top = q('.resource-header'), toggle = q('.resource-search-toggle');
    const searchPanel = document.getElementById(toggle.getAttribute('aria-controls'));
    const search = searchPanel.querySelector('input');
    const add = q('.resource-header-actions .resource-primary');
    const scopeButtons = [...q('.resource-titlebar .resource-scope').querySelectorAll('button')];
    const visible = element => getComputedStyle(element).display !== 'none';
    check(!visible(searchPanel) && toggle.getAttribute('aria-expanded')==='false', 'search is not collapsed by default');
    check(!q('.resource-filter-row') && top.nextElementSibling===q('.resource-filters'), 'old filter toolbar still occupies a separate row');
    const region = q('.resource-scroll');
    const last = [...catalog.querySelectorAll('button[aria-label^="访问原站"]')].at(-1);
    const header = q('.resource-filters'), initialHeader = header.getBoundingClientRect().top;
    const atBottom = () => region.scrollTop + region.clientHeight >= region.scrollHeight - 3;
    const key = async action => { await input(action); await input(action+'-up'); };
    const scrapySave = catalog.querySelector('[aria-label="收藏到我的资料：Scrapy"]');
    const crawleeSave = await wait(()=>catalog.querySelector('[aria-label="已收藏到我的资料：Crawlee"]'), 'stored bookmark not restored on opening catalog');
    check(crawleeSave.dataset.saved === 'true' && crawleeSave.getAttribute('aria-disabled')==='true' && crawleeSave.tabIndex===0,
      'existing save must show a filled, focusable bookmark');
    const scrollState = () => JSON.stringify({top:region.scrollTop,total:region.scrollHeight,client:region.clientHeight,
      active:document.activeElement?.className, trusted:endTrusted, lastVisible:lastVisible()});
    const lastVisible = () => last.getBoundingClientRect().bottom <= region.getBoundingClientRect().bottom
      && last.getBoundingClientRect().top >= region.getBoundingClientRect().top;
    check(region.clientHeight > 200 && region.scrollHeight >= 2 * region.clientHeight, 'test must overflow by multiple rows');
    check(getComputedStyle(region).overflowY === 'auto' && region.tabIndex === 0, 'missing focusable scroll container');
    const boxWide = region.getBoundingClientRect();
    let wheelTrusted = false, endTrusted = false;
    region.addEventListener('wheel', event => { wheelTrusted ||= event.isTrusted; });
    region.addEventListener('keydown', event => { endTrusted ||= event.isTrusted && event.key === 'End'; });
    const wheel = () => input('wheel', boxWide.x+Math.min(120,boxWide.width/2), boxWide.y+Math.min(150,boxWide.height/2));
    await input('focus');
    await wheel();
    await wait(()=>region.scrollTop > 100 && wheelTrusted, 'trusted WebView2 wheel did not scroll the catalog');
    for(let i=0; i<9 && !atBottom(); i++) { await wheel(); await pause(130); }
    await wait(()=>atBottom() && lastVisible(), 'wheel did not reach the bottom card and its button');
    check(header.getBoundingClientRect().top === initialHeader, 'search and filters should remain visible while scrolling');
    region.focus({preventScroll:true});
    await key('home');
    await wait(()=>region.scrollTop < 2, 'trusted Home key did not scroll back to the top');
    await pause(200);
    await key('end');
    try { await wait(()=>endTrusted && atBottom() && lastVisible(), 'trusted End key did not reach the bottom card'); }
    catch(error) { throw Error(String(error)+' '+scrollState()); }

    const color = rgb => [...rgb.matchAll(/[\d.]+/g)].slice(0,3).map(m=>Number(m[0]));
    const brightness = rgb => color(rgb).map(n=>n/255).map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4)
      .reduce((a,v,i)=>a+v*[0.2126,0.7152,0.0722][i],0);
    const contrast = (a,b) => (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
    const slots = [...catalog.querySelectorAll('.resource-mark')];
    check(slots.length === 117 && new Set(slots.map(el=>el.dataset.projectMark)).size === 117,
      'there must be one independent mark for every project');
    const originals = slots.filter(el=>el.dataset.kind==='original');
    const paths = originals.map(el=>el.querySelector('svg path')?.getAttribute('d'));
    check(originals.length===18 && paths.every(Boolean) && new Set(paths).size===18, 'project illustrations repeat or are missing');
    const marks = [...catalog.querySelectorAll('img')];
    check(marks.length === 12 && new Set(marks.map(img=>img.src)).size === 12
      && marks.every(img => img.src.startsWith('data:image/')), 'expected ten independent bundled official marks and two theme variants');
    await wait(()=>marks.every(img => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0), 'bundled marks did not render');
    await input('narrow');
    await wait(()=>innerWidth < 620 && innerHeight < 500, 'test could not set narrow size');
    scopeButtons[1].focus({preventScroll:true});
    await key('tab');
    await wait(()=>document.activeElement===toggle && toggle.matches(':focus-visible'), 'narrow Tab did not reach the search button');
    await key('enter');
    await wait(()=>document.activeElement===search && visible(searchPanel) && toggle.getAttribute('aria-expanded')==='true',
      'narrow keyboard activation did not expand/focus search input');
    check(top.scrollWidth<=top.clientWidth+1 && search.getBoundingClientRect().width>=120,
      'expanded search clips in a narrow window');
    await key('esc');
    await wait(()=>document.activeElement===toggle && !visible(searchPanel), 'Escape did not restore keyboard focus to search');
    await key('tab');
    await wait(()=>document.activeElement===add, 'narrow Tab did not reach Add');
    await key('enter');
    await wait(()=>q('.resource-dialog')?.open && q('.resource-dialog h2')?.textContent==='添加资料', 'existing Add dialog does not open');
    [...q('.resource-dialog').querySelectorAll('button')].find(button=>button.textContent==='取消').click();
    await wait(()=>!q('.resource-dialog').open, 'Add dialog no longer closes normally');
    for (const mode of ['light','dark']) {
      document.documentElement.dataset.resolvedAppearance = mode;
      await pause(75);
      const glyph = q('.resource-original-mark'), tile = glyph.parentElement;
      const sample = getComputedStyle(tile), box = tile.getBoundingClientRect();
      const near = (actual, expected) => Math.abs(actual - expected) <= 1;
      const glyphWidth = glyph.getBoundingClientRect().width;
      check(near(box.width,44) && near(box.height,40) && near(glyphWidth,30),
        mode + ' fallback mark not aligned: ' + [box.width,box.height,glyphWidth,sample.width,sample.height]);
      const cardBackground = getComputedStyle(tile.closest('.resource-card')).backgroundColor;
      check(contrast(brightness(sample.color),brightness(cardBackground)) >= 7, mode + ' icon contrast');
      check(slots.every(slot => {
        const style = getComputedStyle(slot);
        return style.backgroundColor==='rgba(0, 0, 0, 0)' && style.borderTopWidth==='0px';
      }), mode + ' universal logo boxes must be transparent and borderless');
      check([...q('.resource-card-grid').children].every(el=>Math.abs(el.getBoundingClientRect().x - q('.resource-card').getBoundingClientRect().x)<1),
        mode + ' narrow catalog must stay one column');
      check(getComputedStyle(scrapySave).backgroundColor==='rgba(0, 0, 0, 0)'
        && getComputedStyle(scrapySave.querySelector('svg')).fill==='none'
        && getComputedStyle(crawleeSave.querySelector('svg')).fill!=='none',
        mode + ' outlined and filled bookmarks must be distinguishable');
      check(getComputedStyle(last).backgroundColor==='rgba(0, 0, 0, 0)' && getComputedStyle(last).borderTopWidth==='0px'
        && getComputedStyle(last).boxShadow==='none' && getComputedStyle(scrapySave).boxShadow==='none',
        mode + ' lightweight actions must not inherit a button plate or shadow');
      check(contrast(brightness(getComputedStyle(last).color),brightness(cardBackground)) >= 4.5, mode + ' action text contrast');
      const shown = marks.filter(img=>getComputedStyle(img).display!=='none');
      check(shown.length === 10 && new Set(shown.map(img=>img.parentElement.dataset.projectMark)).size===10,
        mode + ' should show exactly one asset for every official mark');
      check(shown.every(img=>{
        const style = getComputedStyle(img);
        const pad = mode==='dark' && img.parentElement.dataset.panel==='paper' ? 6 : 0;
        return near(img.getBoundingClientRect().width,(img.parentElement.dataset.fit==='wide'?38:30)+pad)
          && near(img.getBoundingClientRect().height,30+pad) && style.objectFit==='contain';
      }), mode + ' logos have inconsistent dimensions: ' + shown.map(img=>img.getBoundingClientRect().width+'x'+img.getBoundingClientRect().height));
      const contrastBackings = shown.filter(img=>getComputedStyle(img).backgroundColor !== 'rgba(0, 0, 0, 0)');
      check(contrastBackings.map(img=>img.parentElement.dataset.projectMark).sort().join(',')
        === (mode === 'dark'?'aiohttp,httpbin':''), mode + ' only genuine dark-mode contrast exceptions may have a backing');
      const categoryTile = q('.resource-mark[data-kind="original"]').getBoundingClientRect();
      check(shown.every(img=>near(img.parentElement.getBoundingClientRect().width,categoryTile.width)),
        mode + ' all marks must share a single tile size');
      check(region.scrollWidth <= region.clientWidth + 1, mode + ' horizontal overflow in narrow mode');
      region.focus({preventScroll:true});
      await key('home');
      await wait(()=>region.scrollTop < 2, mode + ' narrow Home did not reach the top');
      await pause(200);
      await key('end');
      try { await wait(()=>atBottom() && lastVisible(), mode + ' cannot reach last button in a narrow window'); }
      catch(error) { throw Error(String(error)+' '+scrollState()); }
    }
    // An isolated desktop proof shows the same top sections as the accepted design.
    await input('evidence');
    await wait(()=>innerWidth > 1000 && innerHeight > 780, 'test could not set evidence viewport');
    const firstCards = [...q('.resource-card-grid').children];
    for (const mode of ['light','dark']) {
      document.documentElement.dataset.resolvedAppearance = mode;
      region.focus({preventScroll:true});
      await key('home');
      await wait(()=>region.scrollTop<2, mode+' top screenshot not reached');
      await pause(180);
      const boxes = firstCards.map(card=>card.getBoundingClientRect());
      check(boxes.length===3 && new Set(boxes.map(box=>box.top)).size===1
        && new Set(boxes.map(box=>box.left)).size===3, mode + ' desktop must retain three columns');
      const bookmarkBox = scrapySave.getBoundingClientRect(), linkBox = firstCards[0].querySelector('.resource-site-link').getBoundingClientRect();
      check(bookmarkBox.right > boxes[0].right - 23 && bookmarkBox.top < boxes[0].top + 23
        && bookmarkBox.width>=32 && bookmarkBox.height>=32, mode+' bookmark geometry/target');
      check(linkBox.right > boxes[0].right - 24 && linkBox.bottom > boxes[0].bottom - 24
        && linkBox.height>=32 && linkBox.top > bookmarkBox.bottom, mode+' link should anchor lower right');
      const headers = [q('.resource-titlebar h1'),...scopeButtons,toggle,add].map(el=>el.getBoundingClientRect());
      check(Math.max(...headers.map(box=>box.top))<Math.min(...headers.map(box=>box.bottom)),
        'desktop title, scopes, and actions did not remain on one row');
      await wait(()=>document.body.dataset.bootReady==='1' && q('#toast')?.hidden, 'isolated shell must finish without a startup error');
      region.blur();
      if(mode==='dark'){
        toggle.click();
        await wait(()=>visible(searchPanel) && document.activeElement===search,'dark expanded view did not activate');
        search.blur();
      }
      await input('capture-'+mode);
      if(mode==='dark'){
        toggle.click();
        toggle.blur();
        await wait(()=>!visible(searchPanel),'evidence search did not close');
      }
    }
    region.focus({preventScroll:true});
    let tabTrusted=false;
    region.addEventListener('keydown', event=>{ tabTrusted ||= event.isTrusted && event.key==='Tab'; });
    await key('tab');
    await wait(()=>tabTrusted && document.activeElement===scrapySave, 'trusted tab did not reach the Scrapy bookmark');
    const focus = getComputedStyle(scrapySave);
    const physicalFocusSize = parseFloat(focus.outlineWidth) * devicePixelRatio;
    check(scrapySave.matches(':focus-visible') && focus.outlineStyle!=='none' && physicalFocusSize>=2,
      'bookmark has no accessible keyboard focus '+JSON.stringify({visible:scrapySave.matches(':focus-visible'),
        outline:focus.outline, width:focus.outlineWidth,dpr:devicePixelRatio, active:document.hasFocus()}));
    let activatedFromKeyboard = false;
    scrapySave.addEventListener('click',event=>{ activatedFromKeyboard ||= event.isTrusted && event.detail===0; });
    await key('enter');
    try {
      await wait(()=>activatedFromKeyboard && scrapySave.dataset.saved==='true'
        && !q('#toast').hidden && q('#toast').textContent === '已收藏到我的资料。', 'keyboard bookmark did not save and announce');
    } catch(error) {
      throw Error(String(error) + ' ' + JSON.stringify({activatedFromKeyboard, saved:scrapySave.dataset.saved,
        disabled:scrapySave.getAttribute('aria-disabled'), toast:q('#toast')?.textContent}));
    }
    toggle.click();
    await wait(()=>visible(searchPanel) && document.activeElement===search, 'search did not expand for catalog filtering');
    fill(search, 'Scrapy 分页');
    await wait(()=>catalog.querySelectorAll('.resource-card').length === 1, 'catalog search not filtered');
    const savedButton = q('.resource-bookmark[aria-label="已收藏到我的资料：Scrapy"]');
    check(savedButton && savedButton.getAttribute('aria-disabled')==='true', 'saved status lost through search');
    savedButton.click();
    const saved = await cmd({action:'search', query:'Scrapy', category:'crawler'});
    check(saved.items.length === 1 && saved.items[0].url === 'https://www.scrapy.org/', 'saved item must be the official homepage once');
    const chooseScope = label => [...q('.resource-scope').querySelectorAll('button')].find(b=>b.textContent===label).click();
    chooseScope('我的资料');
    const savedRow = await wait(()=>[...document.querySelectorAll('.resource-result')].find(b=>b.querySelector('strong')?.textContent==='Scrapy'), 'new bookmark absent from my resources');
    savedRow.click();
    const command = label => [...(q('.resource-detail')?.querySelectorAll('button') ?? [])].find(b=>b.textContent===label);
    (await wait(()=>command('移除'), 'personal remove missing')).click();
    (await wait(()=>command('确认移除'), 'personal remove confirm missing')).click();
    await wait(()=>q('#toast').textContent.startsWith('已从资料库移除'), 'personal removal did not complete');
    chooseScope('推荐资料');
    await wait(()=>q('.resource-bookmark[aria-label="收藏到我的资料：Scrapy"]')?.dataset.saved==='false',
      'returning to recommendations did not clear the removed bookmark state');
    const removed = await cmd({action:'search', query:'Scrapy', category:'crawler'});
    check(removed.items.length === 0 && q('.resource-catalog').querySelectorAll('.resource-card').length === 1, 'removed personal bookmark was seeded again or lost from catalog');
    const category = label=>[...q('[aria-label="推荐分类"]').querySelectorAll('button')].find(b=>b.textContent===label);
    fill(search, '');
    category('任务管理').click();
    await wait(()=>q('.resource-catalog').querySelectorAll('.resource-card').length===4, 'job category is isolated');
    check(q('.resource-catalog button[aria-label="访问原站：Apache Airflow"]').title==='https://airflow.apache.org/',
      'repository fallback missing');
    category('浏览器自动化').click();
    fill(search, 'DrissionPage');
    await wait(()=>q('.resource-card h3')?.textContent==='DrissionPage', 'DrissionPage homepage missing');
    fill(search, 'Selenium');
    await wait(()=>q('.resource-card h3')?.textContent==='Selenium', 'Selenium homepage missing');
    q('.resource-card button[aria-label^="收藏"]').click();
    await wait(()=>q('#toast').textContent==='已收藏到我的资料。', 'Selenium homepage did not save');
    const selenium = await cmd({action:'search', query:'Selenium'});
    check(selenium.items.length===2 && selenium.items.some(x=>x.url==='https://www.selenium.dev/'), 'catalog homepage was not stored separately');
    const previous = await cmd({action:'read',id:oldSelenium.id});
    check(previous.entry.url==='https://www.selenium.dev/documentation/webdriver/waits/' && previous.entry.summary==='Keep this exact URL'
      && previous.entry.category==='opensource',
      'catalog update must not rewrite an existing personal bookmark');
    [...q('.resource-scope').querySelectorAll('button')].find(b=>b.textContent==='我的资料').click();
    check(q('.resource-header h1').textContent === '资料速查', 'old page title');
    const personalCategories = await wait(()=>q('[aria-label="个人分类"]'), 'personal library did not mount');
    check([...personalCategories.querySelectorAll('button')].map(b=>b.textContent).join(',')
      === '全部,爬虫技术文档,开源技术文档,题目挑战网站', 'personal categories changed');
    check(search.value === '', 'catalog search leaked into personal library');
    toggle.click();
    await wait(()=>!visible(searchPanel), 'my library search cannot close separately');
    chooseScope('推荐资料');
    await wait(()=>visible(searchPanel) && search.value==='Selenium', 'restored catalog filter is not shown');
    q('[aria-label="清空搜索关键词"]').click();
    await wait(()=>search.value==='' && visible(searchPanel) && document.activeElement===search, 'clear action did not keep a usable search');
    await key('esc');
    await wait(()=>!visible(searchPanel) && document.activeElement===toggle, 'close search did not move focus back');
    chooseScope('我的资料');
    await wait(()=>!visible(searchPanel),'no-query tab change must not show an unwanted search row');
    toggle.click();
    await wait(()=>visible(searchPanel) && document.activeElement===search,'personal document search did not expand');
    check(!q('.fw2-status, .resource-notice'), 'unexpected inline status footer');
    fill(search, 'target-only');
    const card = await wait(()=>{const c=q('.resource-result'); return c?.textContent.includes('TARGET-ONLY') && c;}, 'no body match');
    card.click();
    const mark = await wait(()=>q('.resource-reader mark'), 'no marked content');
    const box = q('.resource-detail').getBoundingClientRect(), hit = mark.getBoundingClientRect();
    check(hit.bottom > box.top && hit.top < box.bottom && q('.resource-detail').scrollTop > 0, 'long block did not scroll into view');
    check(q('.resource-outline summary') && q('.resource-outline').textContent.includes('Ending'), 'outline missing');
    q('.resource-outline summary').click();
    [...q('.resource-outline').querySelectorAll('button')].find(x=>x.textContent==='Ending').click();
    const atOutline = q('.resource-detail').scrollTop;
    q('.resource-actions button').click();
    await wait(()=>q('dialog.resource-dialog[open]'), 'metadata edit dialog missing');
    const cancel = [...q('dialog.resource-dialog').querySelectorAll('button')].find(b => b.textContent === '取消');
    check(cancel, 'edit cancel unavailable');
    cancel.click();
    await wait(()=>!q('dialog.resource-dialog[open]'), 'metadata edit did not close');
    check(Math.abs(q('.resource-detail').scrollTop-atOutline)<4,'outline lost position');
    const resultLink = await cmd({action:'save_link', category:'practice', title:'Fixture Book', url:'https://example.invalid/never-fetch', tags:'synthetic', summary:'fixture'});
    const same = await cmd({action:'save_link', category:'practice', title:'Fixture Book', url:'https://example.invalid/never-fetch', tags:'synthetic', summary:'fixture'});
    check(same.id === resultLink.id && same.duplicate, 'bookmark dedup failed');
    await cmd({action:'remove', id:same.id});
    const after = await cmd({action:'search', query:'Fixture Book', category:'practice',offset:0});
    check(after.items.length === 0,'removed record persisted');
    [...q('.resource-detail').querySelectorAll('button')].find(b=>b.textContent==='移除').click();
    const confirmRemove = await wait(()=>[...q('.resource-detail').querySelectorAll('button')].find(b=>b.textContent==='确认移除'), 'missing removal confirmation');
    confirmRemove.click();
    await wait(()=>!q('#toast').hidden && q('#toast').textContent.startsWith('已从资料库移除'), 'missing removal toast');
    check(!q('.resource-library').textContent.includes('已从资料库移除'), 'duplicated inline removal message');
    await wait(()=>q('.resource-empty')?.textContent.includes('没有匹配的资料'), 'removed fixture remained in results');
  } catch (error) { result=error?.stack || String(error); }
  await window.__TAURI_INTERNALS__.invoke('resource_trial_finished',{result});
})()
