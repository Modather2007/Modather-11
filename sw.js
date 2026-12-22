const V='modather-v157';
const KEEP='modather-keep'; /* fonts and site icons: kept across updates so they work offline */
const ICONS=['icon-192.png','icon-512.png','icon-maskable-512.png','apple-touch-icon.png','favicon-64.png'];
const TRFILES=['translate.js','layout.js','pdfwriter.js','zipwriter.js','smart.js','worker.js','tts-worker.js','supertonic-worker.js']; /* the Translate tab */
const AIFILES=['ai/ai.js']; /* the AI tab */
const SHELL=['./','index.html','manifest.webmanifest','new-user.json','icon-192.png','icon-512.png','icon-maskable-512.png','apple-touch-icon.png','favicon-64.png']; /* the first install only waits for these small files */
const LATER=[...TRFILES,...AIFILES]; /* the big Translate/AI files are saved quietly in the background, so the app opens faster the first time */
const FONTCSS='https://fonts.googleapis.com/css2?family=Kalam:wght@400;700&family=Dancing+Script:wght@500;700&family=IBM+Plex+Sans:wght@400;500;600&family=Noto+Naskh+Arabic:wght@400;600;700&display=swap';
/* download the fonts once, so the app looks the same with no internet */
async function warmFonts(){try{const c=await caches.open(KEEP);if(await c.match(FONTCSS))return;const r=await fetch(FONTCSS);if(!r.ok)return;const t=await r.clone().text();await c.put(FONTCSS,r);const us=[...new Set([...t.matchAll(/url\((https:[^)]+)\)/g)].map(m=>m[1]))];await Promise.all(us.map(u=>fetch(u).then(x=>x.ok&&c.put(u,x)).catch(()=>{})))}catch(e){}}
/* the Translate tab's code libraries (translation engine, PDF reader, Word reader, OCR) are downloaded once right here, so translating works with no internet
   even if the page was first used before this service worker took control. Each file is kept only if it arrived completely. */
const LIBS=[
 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6',
 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6/dist/ort-wasm-simd-threaded.jsep.mjs',
 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6/dist/ort-wasm-simd-threaded.jsep.wasm',
 /* the plain engine some phone browsers (Safari) ask for */
 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6/dist/ort-wasm-simd-threaded.mjs',
 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6/dist/ort-wasm-simd-threaded.wasm',
 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.5.136/build/pdf.min.mjs',
 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.5.136/build/pdf.worker.min.mjs',
 'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js'
];
async function warmLibs(){try{const c=await caches.open(KEEP);for(const u of LIBS){try{if(await c.match(u))continue;const r=await fetch(u,{mode:'cors'});if(r&&r.ok&&r.status===200)await c.put(u,r)}catch(e){}}}catch(e){}}
/* the Translate/AI files must never be missing after an update: first copy the saved ones into the new cache, then refresh them */
/* big downloads wait a little so the first screen gets the connection to itself */
const later=()=>new Promise(r=>setTimeout(r,12000));
async function carryLater(){try{const c=await caches.open(V);for(const u of LATER){if(await c.match(u))continue;const o=await caches.match(u,{ignoreSearch:true});if(o)await c.put(u,o)}}catch(e){}}
async function freshLater(){try{const c=await caches.open(V);await Promise.all(LATER.map(u=>c.add(new Request(u,{cache:'reload'})).catch(()=>{})))}catch(e){}}
self.addEventListener('install',e=>{e.waitUntil(Promise.all([caches.open(V).then(c=>Promise.all(SHELL.filter(u=>u!=='./').map(u=>c.add(new Request(u,{cache:'reload'})).catch(()=>{}))).then(()=>c.match('index.html')).then(r=>r?c.put('./',r):c.add(new Request('./',{cache:'reload'}))).catch(()=>{})),warmFonts()]).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(carryLater().then(()=>caches.keys()).then(ks=>Promise.all(ks.filter(k=>k.startsWith('modather-')&&k!==V&&k!==KEEP&&k!=='modather-icons').map(k=>caches.delete(k)))).then(()=>self.clients.claim()).then(()=>{later().then(()=>{warmLibs();freshLater()})}))});
/* fast mode for the offline AI: the page becomes cross-origin isolated (several CPU threads). 'credentialless' keeps fonts, icons and Supabase working */
function iso(res){try{if(!res||res.type==='opaque'||res.type==='opaqueredirect'||!res.status)return res;const h=new Headers(res.headers);h.set('Cross-Origin-Opener-Policy','same-origin');h.set('Cross-Origin-Embedder-Policy','credentialless');return new Response(res.body,{status:res.status,statusText:res.statusText,headers:h})}catch(e){return res}}
async function tell(m){const cs=await self.clients.matchAll();cs.forEach(c=>c.postMessage(m))}
async function page(e){
  /* the saved page opens at once; the network copy is fetched in the background for updates */
  const c=await caches.open(V);
  const net=fetch('index.html',{cache:'no-cache'}).then(async r=>{if(r&&r.ok){let ch=false;try{const o=await c.match('index.html');const tag=r.headers.get('ETag');if(o&&tag&&o.headers.get('ETag')===tag)return r; /* same build: nothing to compare or save again */if(o){const x=await o.text(),y=await r.clone().text();ch=x!==y}}catch(z){}await c.put('index.html',r.clone());if(ch)tell('new-build');return r}throw 0});
  if(e&&e.waitUntil){e.waitUntil(net.catch(()=>{}));if(!self.__libsAsked){self.__libsAsked=1;e.waitUntil(later().then(warmLibs));e.waitUntil(caches.open(V).then(c=>Promise.all(LATER.map(u=>c.match(u).then(h=>h||c.add(u)).catch(()=>{})))))}} /* once per start: finishes saving the libraries even if the first try was cut short */
  const hit=await c.match('index.html');
  if(!hit){try{return await net}catch(x){return new Response('Offline',{status:503})}}
  return hit; /* the saved page at once; a newer build is saved in the background and announced with 'new-build' */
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
  if(u.hostname==='api.github.com'||u.hostname.endsWith('.supabase.co')||u.hostname.endsWith('emailjs.com')||u.hostname==='translate.googleapis.com'||u.hostname==='api.mymemory.translated.net')return; /* live data and auth must never be served from cache */
  /* AI tab: local model servers (Ollama, LM Studio ...) and any /api or /v1 call are live data, never cached */
  if(u.origin!==location.origin&&(/^(localhost|127\.|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname)||/^\/(api|v1)\//.test(u.pathname)))return;
  /* Translate tab: model and voice files (hundreds of MB) are stored by the translator itself, the Gemini key is never cached, OCR language data has its own store */
  if(u.hostname==='huggingface.co'||u.hostname.endsWith('.huggingface.co')||u.hostname.endsWith('.hf.co')||u.hostname==='hf-mirror.com'||u.hostname==='generativelanguage.googleapis.com'||u.pathname.indexOf('/@tesseract.js-data/')>=0)return;
  /* Translate tab: its code libraries (PDF reader, speech and OCR engines) are kept across updates so they work offline */
  if(u.hostname==='cdn.jsdelivr.net'||u.hostname==='unpkg.com'||u.hostname==='cdnjs.cloudflare.com'){e.respondWith(caches.open(KEEP).then(c=>c.match(r).then(hit=>hit||fetch(r).then(res=>{if(res&&res.ok&&res.status===200)c.put(r,res.clone());return res}))));return}
  if(u.hostname==='fonts.googleapis.com'||u.hostname.endsWith('.gstatic.com')||(u.hostname==='www.google.com'&&u.pathname.indexOf('/s2/favicons')===0)){
    e.respondWith(caches.open(KEEP).then(c=>c.match(r).then(hit=>hit||fetch(r).then(res=>{if(res&&(res.ok||res.type==='opaque'))c.put(r,res.clone());return res}))));return}
  {const fn=u.pathname.split('/').pop();if(u.origin===location.origin&&(ICONS.includes(fn)||fn==='manifest.webmanifest')){e.respondWith(special(r,u,fn));return}}
  {const fn2=u.pathname.split('/').pop();if(u.origin===location.origin&&fn2==='new-user.json'){e.respondWith(fetch(r,{cache:'no-cache'}).then(res=>{if(res&&res.ok){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return res}).catch(()=>caches.match(r,{ignoreSearch:true}).then(h=>h||new Response('',{status:503}))));return}}
  /* app code files (AI and Translate tabs): the newest copy from the network first, the saved copy only when offline - so an update is never stuck behind an old cached file */
  {const path=u.origin===location.origin?u.pathname:'';if(path&&[...AIFILES,...TRFILES].some(f=>path.endsWith('/'+f)||path.endsWith('/'+f.split('/').pop()))){e.respondWith(caches.match(r,{ignoreSearch:true}).then(h=>{const net=fetch(r,{cache:'no-cache'}).then(res=>{if(res&&res.ok){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return iso(res)});/* a weak phone connection must not freeze the tab: after 3 seconds the saved copy is used */return h?Promise.race([net,new Promise((_,no)=>setTimeout(no,3000))]).catch(()=>iso(h)):net.catch(()=>new Response('',{status:503}))}));return}}
  if(r.mode==='navigate'){if(u.origin===location.origin)e.respondWith(page(e).then(iso));return}
  /* the page file asked for by the app itself (the Refresh button checks it for a new build): never the saved copy first, or an update is never seen */
  if(u.origin===location.origin&&/\/(index\.html)?$/.test(u.pathname)){e.respondWith(page(e).then(iso));return}
  e.respondWith(caches.match(r).then(hit=>{
    /* a saved image or font is used as is, without downloading it again (a new V refreshes them) */
    if(hit&&hit.ok&&(r.destination==='image'||r.destination==='font'))return hit;
    const net=fetch(r).then(res=>{if(res&&(res.ok||res.type==='opaque')){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return res}).catch(()=>hit);
    return hit||net;
  }).then(res=>u.origin===location.origin?iso(res):res));
});