const V='modather-v21';
const KEEP='modather-keep'; /* fonts and site icons: kept across updates so they work offline */
const ICONS=['icon-192.png','icon-512.png','icon-maskable-512.png','apple-touch-icon.png','favicon-64.png'];
const TR=['translate.html','app.js','layout.js','smart.js','pdfwriter.js','zipwriter.js','worker.js','tts-worker.js','supertonic-worker.js']; /* the Translate app */
const CDN='mtranslate-cdn-v1'; /* libraries of the Translate app (kept across updates) */
const SHELL=TR.concat(['./','index.html','manifest.webmanifest','new-user.json','icon-192.png','icon-512.png','icon-maskable-512.png','apple-touch-icon.png','favicon-64.png']);
const FONTCSS='https://fonts.googleapis.com/css2?family=Kalam:wght@400;700&family=Dancing+Script:wght@500;700&family=IBM+Plex+Sans:wght@400;500;600&family=Noto+Naskh+Arabic:wght@400;600;700&display=swap';
/* download the fonts once, so the app looks the same with no internet */
async function warmFonts(){try{const c=await caches.open(KEEP);if(await c.match(FONTCSS))return;const r=await fetch(FONTCSS);if(!r.ok)return;const t=await r.clone().text();await c.put(FONTCSS,r);const us=[...new Set([...t.matchAll(/url\((https:[^)]+)\)/g)].map(m=>m[1]))];await Promise.all(us.map(u=>fetch(u).then(x=>x.ok&&c.put(u,x)).catch(()=>{})))}catch(e){}}
self.addEventListener('install',e=>{e.waitUntil(Promise.all([caches.open(V).then(c=>Promise.all(SHELL.map(u=>c.add(new Request(u,{cache:'reload'})).catch(()=>{})))),warmFonts()]).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('modather-')&&k!==V&&k!==KEEP&&k!=='modather-icons').map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
/* ---- Translate app: same behaviour as its old own worker (network first so versions never mix, cache for offline) ---- */
const trIs=u=>u.origin===location.origin&&TR.includes(u.pathname.split('/').pop());
/* top-level page of Translate only: lets the models use several CPU threads (inside the hub it runs on one thread) */
function iso(res){
  if(!res||res.type==='opaque'||res.status===0||res.status===101)return res;
  const h=new Headers(res.headers);h.set('Cross-Origin-Opener-Policy','same-origin');h.set('Cross-Origin-Embedder-Policy','credentialless');
  return new Response(res.body,{status:res.status,statusText:res.statusText,headers:h});
}
async function trGet(url,wait){
  const c=await caches.open(V);
  try{
    const r=await (wait?Promise.race([fetch(url,{cache:'no-cache'}),new Promise((_,no)=>setTimeout(no,wait))]):fetch(url,{cache:'no-cache'}));
    if(r&&r.ok){c.put(url,r.clone());return r}
    return (await c.match(url,{ignoreSearch:true}))||r;
  }catch(e){
    return (await c.match(url,{ignoreSearch:true}))||new Response('Offline',{status:503});
  }
}
async function cdnFirst(req){
  const c=await caches.open(CDN),hit=await c.match(req);
  if(hit)return hit;
  const res=await fetch(req);
  if(res&&res.ok&&res.status===200)c.put(req,res.clone()); /* only real answers are kept */
  return res;
}
async function tell(m){const cs=await self.clients.matchAll();cs.forEach(c=>c.postMessage(m))}
async function page(){
  const c=await caches.open(V);
  try{
    const r=await Promise.race([fetch('index.html',{cache:'no-cache'}),new Promise((_,no)=>setTimeout(no,4000))]);
    if(r&&r.ok){await c.put('index.html',r.clone());return r}
  }catch(e){}
  return (await c.match('index.html'))||new Response('Offline',{status:503});
}
async function special(r,u,fn){
  const ic=await caches.open('modather-icons'),base=u.origin+u.pathname;
  if(fn==='manifest.webmanifest'){
    const dir=u.origin+u.pathname.replace(/manifest\.webmanifest$/,'');
    const ver=await ic.match(dir+'__ver'),nmr=await ic.match(dir+'__name');
    let res=await caches.match(base,{ignoreSearch:true});if(!res)try{res=await fetch(r)}catch(e){}
    if(!res)return new Response('{}',{status:503});
    if(!ver&&!nmr)return res;
    try{const j=await res.clone().json();
      if(ver){const v=await ver.text();j.icons=(j.icons||[]).map(i=>({...i,src:i.src.split('?')[0]+'?v='+v}))}
      if(nmr){const n=(await nmr.text()).trim();if(n){j.name=n;j.short_name=n.slice(0,12)}}
      return new Response(JSON.stringify(j),{headers:{'Content-Type':'application/manifest+json'}})}catch(e){return res}
  }
  const hit=await ic.match(base);if(hit)return hit;
  return (await caches.match(base,{ignoreSearch:true}))||fetch(r);
}
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;
  const u=new URL(r.url);
  if(u.hostname==='api.github.com'||u.hostname.endsWith('.supabase.co')||u.hostname.endsWith('emailjs.com'))return; /* live data and auth must never be served from cache */
  if(/(^|\.)(huggingface\.co|hf\.co|hf-mirror\.com|googleapis\.com)$/.test(u.hostname)&&u.hostname!=='fonts.googleapis.com')return; /* Translate models: cached by the libraries themselves */
  if(u.hostname==='cdn.jsdelivr.net'||u.hostname==='cdnjs.cloudflare.com'||u.hostname==='unpkg.com'){e.respondWith(cdnFirst(r));return}
  if(u.hostname==='fonts.googleapis.com'||u.hostname.endsWith('.gstatic.com')||(u.hostname==='www.google.com'&&u.pathname.indexOf('/s2/favicons')===0)){
    e.respondWith(caches.open(KEEP).then(c=>c.match(r).then(hit=>hit||fetch(r).then(res=>{if(res&&(res.ok||res.type==='opaque'))c.put(r,res.clone());return res}))));return}
  {const fn=u.pathname.split('/').pop();if(u.origin===location.origin&&(ICONS.includes(fn)||fn==='manifest.webmanifest')){e.respondWith(special(r,u,fn));return}}
  {const fn2=u.pathname.split('/').pop();if(u.origin===location.origin&&fn2==='new-user.json'){e.respondWith(fetch(r,{cache:'no-cache'}).then(res=>{if(res&&res.ok){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return res}).catch(()=>caches.match(r,{ignoreSearch:true})||new Response('',{status:503})));return}}
  if(trIs(u)){
    if(r.mode==='navigate'){e.respondWith(trGet(u.origin+u.pathname,4000).then(x=>r.destination==='document'?iso(x):x))}
    else e.respondWith(trGet(r.url,0).then(iso));
    return;
  }
  if(r.mode==='navigate'){if(u.origin===location.origin)e.respondWith(page());return}
  e.respondWith(caches.match(r).then(hit=>{
    const net=fetch(r).then(res=>{if(res&&(res.ok||res.type==='opaque')){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return res}).catch(()=>hit);
    return hit||net;
  }));
});
