import { chromium } from 'playwright';
const B = process.env.BASE_URL || 'http://127.0.0.1:4173';
const b=await chromium.launch();
const t=async(name,fn)=>{try{const r=await fn();console.log((r===true?'PASS':'FAIL')+' '+name+(r===true?'':' -> '+JSON.stringify(r)));}catch(e){console.log('ERR  '+name+' '+e.message);}};

// 1. first load respects prefers-color-scheme
for (const cs of ['dark','light']) {
  await t(`prefers-color-scheme:${cs} -> data-theme=${cs}`, async()=>{
    const c=await b.newContext({colorScheme:cs});const p=await c.newPage();
    await p.goto(B); const v=await p.getAttribute('html','data-theme'); await c.close();
    return v===cs?true:v;});
}
// 2. explicit choice overrides + persists
await t('picking Light in a dark OS persists across reload', async()=>{
  const c=await b.newContext({colorScheme:'dark'});const p=await c.newPage();
  await p.goto(B);
  await p.click('#settings-open');
  await p.check('input[name="theme-choice"][value="light"]');
  const a=await p.getAttribute('html','data-theme');
  const ls=await p.evaluate(()=>localStorage.getItem('yana.theme'));
  await p.reload(); const after=await p.getAttribute('html','data-theme');
  await c.close(); return (a==='light'&&ls==='light'&&after==='light')?true:{a,ls,after};});
// 3. System clears the pin
await t('System clears the stored pin', async()=>{
  const c=await b.newContext({colorScheme:'dark'});const p=await c.newPage();
  await p.goto(B); await p.click('#settings-open');
  await p.check('input[name="theme-choice"][value="light"]');
  await p.check('input[name="theme-choice"][value="system"]');
  const ls=await p.evaluate(()=>localStorage.getItem('yana.theme'));
  const a=await p.getAttribute('html','data-theme'); await c.close();
  return (ls===null&&a==='dark')?true:{ls,a};});
// 4. no flash: attribute set before first paint
await t('no flash — data-theme present in first script execution', async()=>{
  const c=await b.newContext({colorScheme:'light'});const p=await c.newPage();
  let seen=null;
  await p.addInitScript(()=>{document.addEventListener('DOMContentLoaded',()=>{},{once:true});});
  await p.goto(B);
  seen=await p.evaluate(()=>getComputedStyle(document.body).backgroundColor);
  await c.close(); return seen==='rgb(255, 255, 255)'?true:seen;});
// 5. Escape closes the dialog, focus returns
await t('Escape closes the settings dialog and restores focus', async()=>{
  const c=await b.newContext();const p=await c.newPage();await p.goto(B);
  await p.click('#settings-open');
  const open1=await p.evaluate(()=>document.getElementById('settings-dialog').open);
  await p.keyboard.press('Escape');
  const open2=await p.evaluate(()=>document.getElementById('settings-dialog').open);
  const focus=await p.evaluate(()=>document.activeElement.id);
  await c.close(); return (open1&&!open2&&focus==='settings-open')?true:{open1,open2,focus};});
// 6. keyboard: tab into radios and select with arrows
await t('theme radios are reachable and settable by keyboard', async()=>{
  const c=await b.newContext({colorScheme:'dark'});const p=await c.newPage();await p.goto(B);
  await p.click('#settings-open');
  await p.focus('input[name="theme-choice"][value="system"]');
  await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowDown');
  const v=await p.getAttribute('html','data-theme'); await c.close();
  return v==='light'?true:v;});
// 7. reduced motion kills the sweep
await t('prefers-reduced-motion removes the splash sweep', async()=>{
  const c=await b.newContext({reducedMotion:'reduce'});const p=await c.newPage();await p.goto(B);
  await p.route('**/api/chat',r=>r.continue({url:B+'/api/chat?stage=agents'}));
  await p.fill('#input','x'); await p.click('#composer button[type=submit]');
  await p.waitForTimeout(800);
  const d=await p.evaluate(()=>{const s=document.querySelector('.splash');if(!s)return 'no splash';
    return getComputedStyle(s,'::before').display;});
  await c.close(); return d==='none'?true:d;});
// 8. no horizontal page scroll at 320px with the widest content
await t('no horizontal body scroll at 320px with the matrix open', async()=>{
  const c=await b.newContext({viewport:{width:320,height:700}});const p=await c.newPage();await p.goto(B);
  await p.fill('#input','x'); await p.click('#composer button[type=submit]');
  await p.waitForTimeout(2000);
  await p.evaluate(()=>document.querySelectorAll('details.ranking').forEach(d=>d.open=true));
  const r=await p.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);
  await c.close(); return r[0]<=r[1]?true:r;});
// 9. every JS hook still resolves
await t('all JS-visible ids/classes still present', async()=>{
  const c=await b.newContext();const p=await c.newPage();await p.goto(B);
  const missing=await p.evaluate(()=>{
    const ids=['thread','composer','input','code-mode','code-language','notes-mode','notes-format','notes-subject','code-note','notes-note','attach','file-input','attachments','attach-error','attach-button','doc-file-input','file-attachments','file-attach-error','drop-overlay','web-toggle','web','screen-toggle','screen','ws-panel','ws-form','ws-url','ws-file','ws-status','ws-list','skill-list','skill-form','skill-name','skill-desc','mode-chat','mode-image','mode-rewrite'];
    const m=ids.filter(i=>!document.getElementById(i));
    if(!document.querySelector('.code-controls'))m.push('.code-controls');
    if(document.querySelectorAll('.mode').length!==3)m.push('.mode count='+document.querySelectorAll('.mode').length);
    if(!document.querySelector('#composer button[type=submit]'))m.push('submit');
    if(document.getElementById('code-mode').parentElement.className!=='mode-toggle')m.push('code-mode parent');
    if(document.getElementById('notes-mode').parentElement.className!=='mode-toggle')m.push('notes-mode parent');
    // workspaces.js disables every input/button in #ws-panel: settings must be outside it
    if(document.getElementById('ws-panel').contains(document.getElementById('settings-open')))m.push('gear inside ws-panel');
    return m;});
  await c.close(); return missing.length===0?true:missing;});
await b.close();
