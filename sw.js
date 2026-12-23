/* Einfacher Zwischenspeicher: zuerst Internet, ohne Internet die letzte gespeicherte Fassung */
const CACHE="fussball-v2";
self.addEventListener("install",e=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith("fussball-v")&&x!==CACHE).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener("fetch",e=>{const r=e.request;if(r.method!=="GET"||new URL(r.url).origin!==location.origin||r.headers.has("range"))return;
  const k=r.url.split("?")[0].split("#")[0]; /* ohne ?v=…, damit der Speicher nicht wächst */
  e.respondWith(fetch(r).then(a=>{if(a.ok&&a.status===200){const c=a.clone();caches.open(CACHE).then(x=>x.put(k,c)).catch(()=>{})}return a}).catch(()=>caches.match(k).then(a=>a||(r.mode==="navigate"?caches.match("./"):undefined)).then(a=>a||Response.error())))});
