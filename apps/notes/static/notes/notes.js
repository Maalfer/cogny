/* Editor del vault de notas (cogny). Extraído de notes.html a fichero
   estático: se lintea/versiona como código y no lo re-parsea el motor de
   plantillas en cada render. Los valores de servidor llegan por window.COGNY
   (definido inline en la plantilla). */
const CSRF = window.COGNY.csrf;
// Las subidas grandes (import de bóvedas) van por un subdominio DNS-only fuera de
// Cloudflare, para esquivar su límite de 100 MB por request. El host lo inyecta el
// servidor (UPLOAD_HOST en .env); si está vacío, se sube al mismo origen.
const UPLOAD_HOST = window.COGNY.uploadHost;
const UPLOAD_BASE = UPLOAD_HOST ? ('https://' + UPLOAD_HOST) : '';
let TREE = [];
let FLAT = [];             // flattened list of notes+files for name lookup
let current = null;        // {path, name, content}
let dirty = false;
let saveTimer = null;
let mermaidLoaded = false;
let ED = null;             // editor CodeMirror (Live Preview)
// ED sólo contiene el texto de LA nota que se está editando. Abrir una nota en
// lectura NO rellena CodeMirror: hacerlo creaba cientos de widgets de live
// preview en el mismo tick y bloqueaba la rueda durante ~1 s.
let editorForPath = null;
// Carpetas EXPANDIDAS (por defecto todo contraído → render instantáneo en bóvedas grandes)
const expanded = new Set(JSON.parse(localStorage.getItem('vault-expanded') || '[]'));
let BY_PATH = new Map();   // ruta(minúsculas) -> archivo  (búsqueda O(1) de embeds/imágenes)
let BY_BASE = new Map();   // nombre(+/- extensión) -> archivo
// HTML ya saneado de los bloques del live preview. CodeMirror descarta los
// widgets que salen del viewport y los vuelve a crear al volver: sin esta
// caché, cada vuelta repite marked + DOMPurify en el hilo principal.
const LP_HTML_CACHE = new Map();
const LP_CACHE_MAX = 800;
const LP_PENDING = new Set();   // bloques esperando su postProcess en idle
let lpFlushScheduled = false;
let searchTimer = null;
let dragSrc = null;         // {path, type} del elemento del árbol que se está arrastrando
let dropTargetEl = null;    // elemento con el resaltado de "voy a soltar aquí" activo
const $ = id => document.getElementById(id);
const IMG_EXT = ['png','jpg','jpeg','gif','webp','svg','bmp','ico'];

/* Permiso de escritura del acceso en curso. La UI se apaga en consecuencia
   (botones ocultos por CSS con .role-readonly, acciones cortadas aquí), pero
   quien manda es el servidor: cada endpoint que muta lleva @require_write. */
const CAN_WRITE = window.COGNY.canWrite !== false;
function guardWrite(){
  if(CAN_WRITE) return true;
  alert('Tu acceso a esta bóveda es de sólo lectura.');
  return false;
}

function api(url, body) {
  return fetch(url, {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify(body)}).then(r => r.json());
}
function esc(s){return (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function assetUrl(path){return '/api/notes/asset?path=' + encodeURIComponent(path);}

/* ════════════ Obsidian-flavored Markdown ════════════ */
(function setupMarked(){
  const mathBlock = {name:'mathBlock', level:'block', start(s){return s.indexOf('$$');},
    tokenizer(src){const m=/^\$\$([\s\S]+?)\$\$/.exec(src); if(m) return {type:'mathBlock', raw:m[0], text:m[1]};},
    renderer(t){try{return katex.renderToString(t.text.trim(),{displayMode:true,throwOnError:false});}catch(e){return '<pre>'+esc(t.text)+'</pre>';}}};
  const mathInline = {name:'mathInline', level:'inline', start(s){return s.indexOf('$');},
    tokenizer(src){const m=/^\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\d)/.exec(src); if(m) return {type:'mathInline', raw:m[0], text:m[1]};},
    renderer(t){try{return katex.renderToString(t.text,{throwOnError:false});}catch(e){return esc(t.raw);}}};
  const embed = {name:'embed', level:'inline', start(s){return s.indexOf('![[');},
    tokenizer(src){const m=/^!\[\[([^\]\n]+?)\]\]/.exec(src); if(m) return {type:'embed', raw:m[0], target:m[1]};},
    renderer(t){return `<span class="internal-embed" data-target="${esc(t.target)}"></span>`;}};
  const wikilink = {name:'wikilink', level:'inline', start(s){return s.indexOf('[[');},
    tokenizer(src){const m=/^\[\[([^\]\n]+?)\]\]/.exec(src); if(m) return {type:'wikilink', raw:m[0], target:m[1]};},
    renderer(t){const parts=t.target.split('|'); const tgt=parts[0].trim(); const disp=(parts[1]||tgt.split('#')[0]).trim();
      return `<span class="wikilink" data-target="${esc(tgt)}">${esc(disp)}</span>`;}};
  const highlight = {name:'hl', level:'inline', start(s){return s.indexOf('==');},
    tokenizer(src){const m=/^==(?=\S)([\s\S]+?)==/.exec(src); if(m){const tok=this.lexer.inlineTokens(m[1]); return {type:'hl', raw:m[0], tokens:tok};}},
    renderer(t){return '<mark>'+this.parser.parseInline(t.tokens)+'</mark>';}};
  const tag = {name:'tag', level:'inline', start(s){const i=s.search(/#[A-Za-z]/);return i<0?undefined:i;},
    tokenizer(src){const m=/^#([A-Za-z0-9_/-]*[A-Za-z_/-][A-Za-z0-9_/-]*)/.exec(src); if(m) return {type:'tag', raw:m[0], tag:m[1]};},
    renderer(t){return `<a class="tag-pill" data-tag="${esc(t.tag)}">#${esc(t.tag)}</a>`;}};
  const comment = {name:'comment', level:'inline', start(s){return s.indexOf('%%');},
    tokenizer(src){const m=/^%%[\s\S]*?%%/.exec(src); if(m) return {type:'comment', raw:m[0]};},
    renderer(){return '';}};
  marked.use({gfm:true, breaks:true, extensions:[mathBlock, mathInline, embed, wikilink, highlight, tag, comment]});
})();

function parseFrontmatter(src){
  const m=/^---\n([\s\S]*?)\n---\n?/.exec(src);
  if(!m) return {body:src, props:null};
  const props=[];
  m[1].split('\n').forEach(line=>{
    const mm=/^([A-Za-z0-9_ -]+):\s*(.*)$/.exec(line);
    if(mm) props.push([mm[1].trim(), mm[2].trim()]);
  });
  return {body: src.slice(m[0].length), props: props.length?props:null};
}
function extractFootnotes(src){
  const defs={};
  src=src.replace(/^\[\^([^\]]+)\]:\s?(.*)$/gm,(m,id,txt)=>{defs[id]=txt;return '';});
  const ids=Object.keys(defs);
  if(!ids.length) return src;
  let n=0; const order=[];
  src=src.replace(/\[\^([^\]]+)\]/g,(m,id)=>{ if(!(id in defs))return m; if(!order.includes(id))order.push(id);
    const i=order.indexOf(id)+1; return `<sup class="fn-ref" id="fnref-${esc(id)}"><a href="#fn-${esc(id)}">[${i}]</a></sup>`;});
  if(!order.length) return src;
  let foot='\n\n<hr>\n<ol class="footnotes">';
  order.forEach(id=>{foot+=`<li id="fn-${esc(id)}">${esc(defs[id])} <a href="#fnref-${esc(id)}">↩</a></li>`;});
  foot+='</ol>';
  return src+foot;
}

/* El Markdown de una nota es contenido de usuario (cualquier editor puede
   escribirlo) y `marked` deja pasar HTML crudo embebido tal cual: sin este
   saneado, `<img onerror=...>` o `<script>` dentro de una nota se ejecutarían
   en la sesión de quien la abra, incluida la del propietario. KaTeX/Mermaid
   necesitan MathML, SVG y clases/estilos inline, así que se permiten esos
   perfiles en vez de una allowlist mínima de HTML. */
const SANITIZE_CONFIG = {USE_PROFILES: {html: true, mathMl: true, svg: true}};

function renderMarkdown(src){
  const {body, props}=parseFrontmatter(src);
  let html='';
  if(props){html+='<div class="note-props"><table>';
    props.forEach(([k,v])=>{html+=`<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;});
    html+='</table></div>';}
  let md=extractFootnotes(body);
  html+=marked.parse(md);
  return DOMPurify.sanitize(html, SANITIZE_CONFIG);
}

// Icono por tipo de callout (los 13 de Obsidian). Trazados SVG propios,
// `currentColor` para que el CSS del tema los tina con el color de la franja
// (--cl). El fallback (info) coincide con el icono unico que usabamos
// antes - si alguien serializa un callout sin tipo conocido, ve el circulo
// de informacion en vez de nada.
const CALLOUT_ICONS = {
  note:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4z"/></svg>',
  info:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 11v5M12 8h.01"/></svg>',
  todo:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8 12 3 3 5-6"/></svg>',
  tip:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v3M12 19v3M5 12H2M22 12h-3M19 5l-2 2M7 17l-2 2M19 19l-2-2M7 7 5 5"/><circle cx="12" cy="12" r="4"/></svg>',
  abstract:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h6M8 17h4"/></svg>',
  summary: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h12M4 18h8"/></svg>',
  success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/></svg>',
  check:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/></svg>',
  done:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/></svg>',
  question:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.3 9.3a3 3 0 1 1 4.2 1.7c-.8.4-1 1-1 1.8v.3M12 17h.01"/></svg>',
  warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 2 21h20L12 3.5z"/><path d="M12 10v5M12 18h.01"/></svg>',
  caution: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 2 21h20L12 3.5z"/><path d="M12 10v5M12 18h.01"/></svg>',
  attention:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 2 21h20L12 3.5z"/><path d="M12 10v5M12 18h.01"/></svg>',
  failure: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 9 6 6M15 9l-6 6"/></svg>',
  danger:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 9 6 6M15 9l-6 6"/></svg>',
  error:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 9 6 6M15 9l-6 6"/></svg>',
  bug:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5l-2 2v4l-3 1.5L4 14l3 .5L7 19l-2 1.5L7 22h10l2-1.5L17 19l-.5-4.5L20 14l1-1.5L18 11V7l-2-2-2 1-2-1-2 1z"/><circle cx="12" cy="13" r="3"/></svg>',
  example: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 9h6v6H9z"/></svg>',
  quote:   '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h4v4H8c0 2 1 3 3 3v2c-3 0-5-2-5-5V7zm10 0h4v4h-3c0 2 1 3 3 3v2c-3 0-5-2-5-5V7z"/></svg>',
};
const CALLOUT_ICON = CALLOUT_ICONS.info;
function calloutIconFor(type) {
  return CALLOUT_ICONS[type] || CALLOUT_ICON;
}
const COPY_ICON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
// Añade un botón "copiar" a un <pre> de código y un bloque "raw" hermano
// con el texto plano del código (idempotente). El botón sirve al editor
// (clic → portapapeles); el bloque raw es invisible en el editor (CSS en
// notes.css) y se imprime sólo en el PDF (notes_print.css), para que copiar
// el bloque desde el visor de PDF devuelva el código fuente con sus saltos
// de línea originales — el <pre> resaltado usa `white-space:pre-wrap` y
// mezcla saltos visuales con saltos lógicos al copiar, que es justo el
// problema que evita este bloque hermano.
function addCopyBtn(pre){
  if(pre.querySelector('.code-copy,.code-source-wrap')) return;       // ya lo tiene
  const code=pre.querySelector('code'); if(!code) return;
  // Capturar el texto ANTES de que el bucle que llama a `addCopyBtn` haya
  // pasado por highlight.js no aplica aquí (ya pasó), pero `textContent` lo
  // lee igual de bien: devuelve la concatenación de los nodos de texto
  // del <code>, que con o sin los <span> de highlight es el mismo string.
  const rawText=code.textContent;
  const btn=document.createElement('button');
  btn.className='code-copy'; btn.type='button';
  btn.title='Copiar'; btn.setAttribute('aria-label','Copiar código');
  btn.innerHTML=COPY_ICON;
  // evita que CodeMirror capture el clic (mover el cursor / seleccionar)
  btn.addEventListener('mousedown', e=>e.preventDefault());
  btn.addEventListener('click', async e=>{
    e.preventDefault(); e.stopPropagation();
    const text=rawText;
    try{ await navigator.clipboard.writeText(text); }
    catch(_){ const ta=document.createElement('textarea'); ta.value=text;
      ta.style.cssText='position:fixed;opacity:0'; document.body.appendChild(ta);
      ta.select(); try{document.execCommand('copy');}catch(__){} ta.remove(); }
    btn.classList.add('copied'); btn.innerHTML=CHECK_ICON; btn.title='¡Copiado!';
    setTimeout(()=>{ btn.classList.remove('copied'); btn.innerHTML=COPY_ICON; btn.title='Copiar'; }, 1400);
  });
  pre.appendChild(btn);
  // Bloque "raw" hermano del <pre>: oculto en el editor (notes.css), visible
  // en el PDF (notes_print.css). Va como hermano y no dentro del <pre> para
  // que el `white-space:pre` del raw no afecte al resaltado y para que el
  // CSS del PDF le pueda dar `column-span:all` en apaisado (sólo aplica a
  // hijos directos del contenedor multicol).
  // Si el bloque está vacío (p.ej. un ``` ``` sin contenido) no tiene sentido
  // imprimirlo: saltamos el wrap para no llenar el PDF de cajitas con la
  // etiqueta y nada dentro.
  if(!rawText.trim()) return;
  const wrap=document.createElement('div');
  wrap.className='code-source-wrap';
  const lbl=document.createElement('div');
  lbl.className='code-source-label';
  lbl.textContent='Texto del código';
  const src=document.createElement('pre');
  src.className='code-source';
  const srcCode=document.createElement('code');
  srcCode.textContent=rawText;
  src.appendChild(srcCode);
  wrap.appendChild(lbl);
  wrap.appendChild(src);
  pre.parentNode.insertBefore(wrap, pre.nextSibling);
}
function wrapTables(container){
  container.querySelectorAll('table').forEach(tbl=>{
    if(tbl.closest('.table-wrap')) return;
    if(tbl.closest('.note-props')) return;
    const w=document.createElement('div'); w.className='table-wrap';
    tbl.parentNode.insertBefore(w, tbl); w.appendChild(tbl);
  });
}
// Las imágenes sin width/height se cargan con alto 0 y luego "empujan" todo lo
// de abajo al llegar su tamaño real → en notas largas con varias imágenes eso
// se nota como saltos al hacer scroll (el contenido se mueve bajo el cursor).
// Guardamos el tamaño natural la primera vez que carga cada imagen y, en los
// renders siguientes (reabrir la nota, cambiar de modo…), lo aplicamos de
// entrada como atributos width/height: el navegador reserva el hueco correcto
// desde el primer pintado (mapea width/height a aspect-ratio automáticamente).
let imgDimCache=null;
function loadImgDimCache(){
  if(imgDimCache) return imgDimCache;
  try{ imgDimCache=JSON.parse(localStorage.getItem('cogny-img-dims')||'{}'); }catch(_){ imgDimCache={}; }
  return imgDimCache;
}
let imgDimSaveTimer=null;
function saveImgDimCache(){
  clearTimeout(imgDimSaveTimer);
  imgDimSaveTimer=setTimeout(()=>{ try{ localStorage.setItem('cogny-img-dims', JSON.stringify(imgDimCache)); }catch(_){} }, 400);
}
// El árbol del servidor ya trae `dims` (leídas de la cabecera del fichero) para
// las imágenes de la bóveda. Así la PRIMERA apertura reserva el hueco; el
// localStorage sigue sirviendo para imágenes externas y como fallback si el
// árbol aún no se ha cargado.
function dimsForImgSrc(src){
  const cache=loadImgDimCache();
  const hit=cache[src];
  if(hit) return hit;
  if(src.startsWith('/api/notes/asset?')){
    let path=null;
    try{ path=new URL(src, location.href).searchParams.get('path'); }catch(_){}
    if(path){
      const f=findFileByName(path);
      if(f && Array.isArray(f.dims) && f.dims[0]>0 && f.dims[1]>0) return f.dims;
    }
  }
  return null;
}
function applyImgDimHint(img){
  if(img.getAttribute('width')) return;   // ya trae tamaño explícito (p.ej. embed |400)
  const src=img.getAttribute('src')||''; if(!src) return;
  const dim=dimsForImgSrc(src);
  if(dim){ img.width=dim[0]; img.height=dim[1]; }
  img.addEventListener('load', ()=>{
    if(!img.naturalWidth) return;
    const cache=loadImgDimCache(), cur=cache[src];
    if(cur && cur[0]===img.naturalWidth && cur[1]===img.naturalHeight) return;
    cache[src]=[img.naturalWidth, img.naturalHeight];
    saveImgDimCache();
  }, {once:true});
}
// Resaltar un bloque grande llega a costar cientos de ms con CPU lenta. En el
// lector y en el live preview se reparte entre idle callbacks; en el pane de
// impresión se mantiene síncrono para que el PDF no se quede sin resaltar.
const HL_PENDING = [];
let hlFlushScheduled = false;
function scheduleHlFlush(){
  if(hlFlushScheduled || !HL_PENDING.length) return;
  hlFlushScheduled=true;
  const run=()=>{
    hlFlushScheduled=false;
    const start=performance.now();
    while(HL_PENDING.length && performance.now()-start<6){
      const code=HL_PENDING.shift();
      if(!code.isConnected) continue;
      try{ window.hljs && hljs.highlightElement(code); }catch(e){}
    }
    if(HL_PENDING.length) scheduleHlFlush();
  };
  if(window.requestIdleCallback) requestIdleCallback(run, {timeout:150});
  else requestAnimationFrame(run);
}
function postProcess(container, depth, opts){
  depth=depth||0; opts=opts||{};
  wrapTables(container);
  // Code blocks: mermaid + syntax highlight
  let hasMermaid=false;
  container.querySelectorAll('pre code').forEach(code=>{
    const cls=code.className||'';
    const lang=(cls.match(/language-([\w-]+)/)||[])[1];
    if(lang==='mermaid'){ const pre=code.closest('pre'); const div=document.createElement('div');
      div.className='mermaid'; div.textContent=code.textContent; pre.replaceWith(div); hasMermaid=true; return; }
    if(opts.deferHighlight && window.hljs) HL_PENDING.push(code);
    else { try{ window.hljs && hljs.highlightElement(code); }catch(e){} }
    addCopyBtn(code.closest('pre'));
  });
  if(opts.deferHighlight) scheduleHlFlush();
  // Callouts: blockquote whose first line is [!type] Title
  container.querySelectorAll('blockquote').forEach(bq=>{
    const first=bq.querySelector('p'); if(!first) return;
    if(!/^\s*\[![A-Za-z]+\]/.test(first.textContent)) return;
    const type=(/^\s*\[!([A-Za-z]+)\]/.exec(first.textContent)||[])[1].toLowerCase();
    // First paragraph holds "[!type] Title <br> body…": split at the first <br>
    const html=first.innerHTML;
    const brm=html.match(/<br\s*\/?>/i);
    let titleHtml=brm?html.slice(0,html.indexOf(brm[0])):html;
    const bodyHtml=brm?html.slice(html.indexOf(brm[0])+brm[0].length):'';
    const title=titleHtml.replace(/^\s*\[![A-Za-z]+\][+-]?\s*/,'').trim()
      || (type.charAt(0).toUpperCase()+type.slice(1));
    if(bodyHtml.trim()) first.innerHTML=bodyHtml; else first.remove();
    const wrap=document.createElement('div'); wrap.className='callout'; wrap.dataset.cl=type;
    const body=document.createElement('div'); body.className='callout-content';
    while(bq.firstChild) body.appendChild(bq.firstChild);
    wrap.innerHTML=`<div class="callout-title">${calloutIconFor(type)}<span>${title}</span></div>`;
    wrap.appendChild(body); bq.replaceWith(wrap);
  });
  // Resolve relative images
  container.querySelectorAll('img').forEach(img=>{
    const src=img.getAttribute('src')||'';
    if(!/^(https?:|data:|\/)/.test(src)){
      const f=findFileByName(decodeURIComponent(src));
      if(f) img.src=assetUrl(f.path);
    }
    applyImgDimHint(img);
  });
  // Wikilink existence styling
  container.querySelectorAll('.wikilink').forEach(w=>{
    const name=(w.dataset.target||'').split('#')[0].split('|')[0].trim();
    if(!findFileByName(name)) w.classList.add('missing');
  });
  // Embeds
  if(depth<3) container.querySelectorAll('.internal-embed').forEach(el=>resolveEmbed(el, depth));
  // Mermaid (lazy)
  if(hasMermaid) renderMermaid(container);
  // Las primeras imágenes se cargan enseguida; el resto se diferencia hasta que
  // entran en pantalla. Sin esto, una nota con 50 capturas descargaba y
  // decodificaba las 50 al abrirla, con el consiguiente salto del texto.
  if(!opts.noLazy){
    let seen=0;
    container.querySelectorAll('img').forEach(img=>{
      if(seen++>1 && img.loading!=='eager'){ img.loading='lazy'; img.decoding='async'; }
    });
  }
}

// Extrae solo una sección (encabezado) de una nota, como hace Obsidian con
// ![[nota#Encabezado]]. Devuelve el markdown desde ese encabezado hasta el
// siguiente del mismo nivel o superior. Si no la encuentra, devuelve todo.
function extractSection(md, heading){
  if(!heading) return md;
  const target=heading.replace(/^#*/,'').trim().toLowerCase();
  if(!target) return md;
  const lines=md.split('\n');
  let start=-1, level=0;
  for(let i=0;i<lines.length;i++){
    const m=/^(#{1,6})\s+(.*)$/.exec(lines[i]);
    if(m && m[2].trim().toLowerCase()===target){ start=i; level=m[1].length; break; }
  }
  if(start<0) return md;
  let end=lines.length;
  for(let i=start+1;i<lines.length;i++){
    const m=/^(#{1,6})\s+/.exec(lines[i]);
    if(m && m[1].length<=level){ end=i; break; }
  }
  return lines.slice(start, end).join('\n');
}
// Las notas incrustadas (![[nota]]) se releían y re-renderizaban en cada apertura
// o cada edición del bloque. Cacheamos la petición (promesa, para deduplicar
// varias inserciones de la misma nota) mientras no se guarde esa nota.
const EMBED_FETCH_CACHE=new Map();
const EMBED_CACHE_MAX=40;
function cachedNoteContent(path){
  let pending=EMBED_FETCH_CACHE.get(path);
  if(!pending){
    pending=fetch('/api/notes/file?path='+encodeURIComponent(path))
      .then(r=>r.json()).then(res=>res.content||'');
    pending.catch(()=>EMBED_FETCH_CACHE.delete(path));
    if(EMBED_FETCH_CACHE.size>=EMBED_CACHE_MAX)
      EMBED_FETCH_CACHE.delete(EMBED_FETCH_CACHE.keys().next().value);
    EMBED_FETCH_CACHE.set(path,pending);
  }
  return pending;
}
function resolveEmbed(el, depth){
  const raw=el.dataset.target||'';
  const [namePart, extra]=raw.split('|');
  const name=namePart.split('#')[0].trim();
  const section=namePart.indexOf('#')>=0 ? namePart.slice(namePart.indexOf('#')+1) : '';
  const f=findFileByName(name);
  if(!f){ el.innerHTML='<span class="embed-missing">⚠ No encontrado: '+esc(name)+'</span>'; return; }
  const ext=(f.ext||f.path.split('.').pop()||'').toLowerCase();
  if(IMG_EXT.includes(ext)){
    // Tamaño estilo Obsidian: |ancho  o  |anchoxalto
    const m=(extra||'').trim().match(/^(\d+)(?:x(\d+))?$/);
    let dim=''; if(m){ dim+=` width="${m[1]}"`; if(m[2]) dim+=` height="${m[2]}"`; }
    el.innerHTML=`<img src="${assetUrl(f.path)}"${dim}>`; el.style.border='none';
    if(!m) applyImgDimHint(el.querySelector('img'));
    return;
  }
  if(ext==='pdf'){ el.innerHTML=`<iframe src="${assetUrl(f.path)}" style="width:100%;height:480px;border:0"></iframe>`; return; }
  if(ext==='md'){
    const titleTxt = section ? `${f.name} › ${section.replace(/^\^/,'')}` : f.name;
    el.innerHTML=`<div class="embed-title" data-open="${esc(f.path)}">▣ ${esc(titleTxt)}</div><div class="embed-body">Cargando…</div>`;
    el.querySelector('.embed-title').onclick=()=>openNote(f.path);
    cachedNoteContent(f.path).then(content=>{
      const bodyEl=el.querySelector('.embed-body'); if(!bodyEl)return;
      const md = section && !section.startsWith('^') ? extractSection(content||'', section) : (content||'');
      bodyEl.innerHTML=renderMarkdown(md); postProcess(bodyEl, depth+1);
    }).catch(()=>{}); return;
  }
  el.innerHTML=`<a class="embed-title" href="${assetUrl(f.path)}" target="_blank">⬇ ${esc(f.name)}</a>`;
}

async function renderMermaid(container){
  const nodes=container.querySelectorAll('.mermaid'); if(!nodes.length) return;
  if(!mermaidLoaded){
    await new Promise((res,rej)=>{const s=document.createElement('script');
      s.src='/static/vendor/mermaid.min.js?v=' + window.COGNY.assetVersion; s.onload=res; s.onerror=rej; document.head.appendChild(s);}).catch(()=>{});
    if(window.mermaid){ mermaid.initialize({startOnLoad:false, theme:'dark'}); mermaidLoaded=true; }
  }
  try{ window.mermaid && await mermaid.run({nodes:[...nodes]}); }catch(e){}
}

/* ════════════ Tree ════════════ */
function flatten(items){ items.forEach(it=>{
  if(it.type==='folder') flatten(it.children||[]);
  else {
    FLAT.push(it);
    BY_PATH.set(it.path.toLowerCase(), it);
    const base=it.path.split('/').pop().toLowerCase();
    if(!BY_BASE.has(base)) BY_BASE.set(base, it);
    const noExt=base.replace(/\.[^.]+$/,'');
    if(!BY_BASE.has(noExt)) BY_BASE.set(noExt, it);
  }
}); }
function findFileByName(name){
  name=name.replace(/\\/g,'/');
  const hit=BY_PATH.get(name.toLowerCase()); if(hit) return hit;
  const base=name.split('/').pop().toLowerCase();
  return BY_BASE.get(base) || BY_BASE.get(base.replace(/\.[^.]+$/,'')) || null;
}

function iconFolder(open){return open
  ? '<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><path d="M19 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h6l2 2h7a2 2 0 0 1 2 2H4v10l2.14-7H23l-2.28 7.62A2 2 0 0 1 19 20z"/></svg>'
  : '<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>';}
const iconNote='<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>';
const iconImg='<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5l3.5-4.5z"/></svg>';
const iconFile='<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-7-7zm0 7V3.5L18.5 9H13z"/></svg>';
const iconChev='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8.59 16.59 13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>';
const iconDots='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>';

function persistExpanded(){ localStorage.setItem('vault-expanded', JSON.stringify([...expanded])); }
// Construye los hijos de una carpeta SOLO cuando hace falta (perezoso) → en bóvedas
// grandes nunca se crea DOM de ramas cerradas, así el árbol va fluido.
function buildChildren(kids){
  if(kids.dataset.built) return;
  const frag=document.createDocumentFragment();
  buildTreeDOM(kids._items||[], frag, kids._depth||0, kids._parentPath||'');
  kids.appendChild(frag); kids.dataset.built='1';
}
function buildTreeDOM(items, container, depth, parentPath){
  items.forEach(it=>{
    const row=document.createElement('div');
    // Gris tanto lo marcado a mano como lo que hereda la marca de su carpeta:
    // el color dice "esto no se ve desde /conocimiento", y eso es igual de
    // cierto en las dos situaciones.
    row.className='tree-row'+(it.type==='file'?' is-file':'')+((it.private||it.private_inherited)?' is-private':'');
    row.dataset.path=it.path; row.dataset.type=it.type;
    // La carpeta de adjuntos concentra cientos de imágenes subidas por el backend
    // (upload() la fuerza siempre en la raíz): no se puede arrastrar ni recibir
    // sueltas "dentro" o se rompería esa ruta fija y el propósito de la carpeta.
    // OJO: comparar por PATH (no por nombre) — si no, una subcarpeta cualquiera
    // que el usuario llame "Adjuntos" en otro sitio del árbol heredaría por error
    // esta restricción (no expandible / no arrastrable).
    const isAttach=(it.type==='folder' && it.path==='Adjuntos');
    if(it.type==='folder'){
      // No expandible por click, para no generar un DOM enorme que ralentiza la web.
      const isOpen=!isAttach && expanded.has(it.path); if(!isOpen && !isAttach) row.classList.add('collapsed');
      row.innerHTML=`<span class="twirl">${isAttach?'':iconChev}</span>${iconFolder(isOpen)}<span class="label">${esc(it.name)}</span><button class="row-menu" aria-label="Opciones de ${esc(it.name)}">${iconDots}</button>`;
      container.appendChild(row);
      const kids=document.createElement('div'); kids.className='tree-children'+(isOpen?'':' hidden');
      kids._items=it.children||[]; kids._depth=depth+1; kids._parentPath=it.path;
      container.appendChild(kids);
      if(isOpen) buildChildren(kids);
      row.setAttribute('tabindex','0');
      row.setAttribute('role','button');
      row.setAttribute('aria-expanded', isOpen.toString());
      row.addEventListener('click', e=>{ if(e.target.closest('.row-menu'))return;
        if(isAttach) return;
        const willOpen=kids.classList.contains('hidden');
        if(willOpen) buildChildren(kids);
        kids.classList.toggle('hidden', !willOpen); row.classList.toggle('collapsed', !willOpen);
        row.querySelector('.ico').outerHTML=iconFolder(willOpen);
        row.setAttribute('aria-expanded', willOpen.toString());
        if(willOpen) expanded.add(it.path); else expanded.delete(it.path);
        persistExpanded();});
      row.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();row.click();}
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();
          const rows=[...document.querySelectorAll('#vault-tree .tree-row')].filter(r=>!r.closest('.tree-children.hidden'));
          const i=rows.indexOf(row);const next=rows[i+(e.key==='ArrowDown'?1:-1)];if(next)next.focus();}});
      if(!isAttach) wireRowDrop(kids, it.path);
    } else {
      const ico=it.type==='note'?iconNote:(IMG_EXT.includes(it.ext)?iconImg:iconFile);
      row.innerHTML=`<span style="width:16px"></span>${ico}<span class="label">${esc(it.name)}</span><button class="row-menu" aria-label="Opciones de ${esc(it.name)}">${iconDots}</button>`;
      if(current && current.path===it.path) row.classList.add('active');
      row.setAttribute('tabindex','0');
      container.appendChild(row);
      row.addEventListener('click', e=>{ if(e.target.closest('.row-menu'))return;
        if(it.type==='note') openNote(it.path); else window.open(assetUrl(it.path),'_blank');});
      row.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();row.click();}
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();
          const rows=[...document.querySelectorAll('#vault-tree .tree-row')].filter(r=>!r.closest('.tree-children.hidden'));
          const i=rows.indexOf(row);const next=rows[i+(e.key==='ArrowDown'?1:-1)];if(next)next.focus();}});
    }
    const menuBtn=row.querySelector('.row-menu');
    menuBtn.addEventListener('click', e=>{e.stopPropagation(); showCtxMenu(e, it);});
    menuBtn.draggable=false;   // que un clic impreciso sobre "···" no arranque el drag de la fila
    // Clic derecho sobre la fila abre el mismo menú que el botón "···"
    // (antes sólo se podía abrir con el botón; el menú contextual real
    // del sistema operativo no se usaba para nada en el árbol).
    row.addEventListener('contextmenu', e=>{ e.preventDefault(); showCtxMenu(e, it); });
    wireRowDrag(row, it, parentPath, isAttach);
  });
}

/* ════════════ Arrastrar y soltar en el árbol (reordenar / mover de carpeta) ════════════ */
function fsName(path){ return path.split('/').pop(); }
function parentPathOf(path){ const p=path.split('/'); p.pop(); return p.join('/'); }
function findNode(items, path){
  for(const n of items){
    if(n.path===path) return n;
    if(n.type==='folder'){ const f=findNode(n.children||[], path); if(f) return f; }
  }
  return null;
}
function setDropVisual(el, mode){
  if(dropTargetEl && (dropTargetEl!==el || dropTargetEl.dataset.dropMode!==mode)) clearDropVisual();
  el.classList.add('drop-'+mode); el.dataset.dropMode=mode; dropTargetEl=el;
}
function clearDropVisual(){
  if(dropTargetEl){ dropTargetEl.classList.remove('drop-before','drop-after','drop-into'); delete dropTargetEl.dataset.dropMode; }
  dropTargetEl=null;
}
// Cablea dragstart/dragover/drop de UNA fila (nota, archivo o carpeta) del árbol.
function wireRowDrag(row, it, parentPath, isAttach){
  if(!CAN_WRITE) return;
  if(isAttach) return;   // Adjuntos no se puede arrastrar (ruta fija en el backend)
  // En móvil, draggable=true rompe el scroll táctil del árbol (Chrome/Android interpreta
  // el dedo sobre la fila como intento de drag en vez de scroll). Como no hay soporte de
  // reordenar por touch de todos modos, se desactiva por debajo del breakpoint móvil.
  if(window.innerWidth<768) return;
  row.draggable=true;
  row.addEventListener('dragstart', e=>{
    e.stopPropagation();
    dragSrc={path:it.path, type:it.type};
    e.dataTransfer.effectAllowed='move';
    e.dataTransfer.setData('text/plain', it.path);   // Firefox exige setData para permitir el drag
    requestAnimationFrame(()=>row.classList.add('dragging'));
  });
  row.addEventListener('dragend', ()=>{ row.classList.remove('dragging'); clearDropVisual(); dragSrc=null; });
  row.addEventListener('dragover', e=>{
    if(!dragSrc || dragSrc.path===it.path) return;
    const rect=row.getBoundingClientRect(); const y=e.clientY-rect.top, h=rect.height;
    const canDropInto = it.type==='folder' && !isAttach;
    const mode = (canDropInto && y>h*0.25 && y<h*0.75) ? 'into' : (y<h/2 ? 'before' : 'after');
    // La carpeta destino EFECTIVA es esta misma (modo "into") o su padre (before/after,
    // reordenar como hermano). Si arrastramos una carpeta, ninguna de las dos puede ser
    // ella misma ni un descendiente suyo — si no, se movería dentro de sí misma. Comprobar
    // solo `it.path` (como en un primer intento) se queda corto: soltar sobre una NOTA que
    // vive dentro de una subcarpeta de la carpeta arrastrada también sería un ciclo, porque
    // el padre de esa nota (el targetParent real) sigue siendo un descendiente.
    const targetParent = mode==='into' ? it.path : parentPath;
    if(dragSrc.type==='folder' && (targetParent===dragSrc.path || targetParent.startsWith(dragSrc.path+'/'))) return;
    e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect='move';
    setDropVisual(row, mode);
  });
  row.addEventListener('drop', e=>{
    if(!dragSrc || dragSrc.path===it.path) return;
    e.preventDefault(); e.stopPropagation();
    const mode=row.dataset.dropMode; const src=dragSrc; dragSrc=null; clearDropVisual();
    if(!mode) return;
    if(mode==='into') dropItem(src, it.path, null, null);
    else dropItem(src, parentPath, fsName(it.path), mode);
  });
}
// Cablea el contenedor de hijos de una carpeta, para poder soltar "dentro" cuando
// está vacía o cuando se apunta al hueco bajo el último elemento visible.
function wireRowDrop(kids, folderPath){
  kids.addEventListener('dragover', e=>{
    if(!dragSrc || e.target!==kids) return;
    if(dragSrc.type==='folder' && (folderPath===dragSrc.path || folderPath.startsWith(dragSrc.path+'/'))) return;
    e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect='move';
    setDropVisual(kids, 'into');
  });
  kids.addEventListener('drop', e=>{
    if(!dragSrc || e.target!==kids) return;
    e.preventDefault(); e.stopPropagation();
    const src=dragSrc; dragSrc=null; clearDropVisual();
    dropItem(src, folderPath, null, null);
  });
}
// Mueve (si hace falta) y/o fija el nuevo orden tras soltar. `anchorName` es el
// nombre del hermano de referencia en la carpeta destino ('before'/'after'), o
// null para soltar al final (incluido el caso "dentro de esta carpeta").
async function dropItem(src, targetParent, anchorName, anchorSide){
  if(!guardWrite()) return;
  const sourceParent=parentPathOf(src.path);
  const sameParent=sourceParent===targetParent;
  const workingName=fsName(src.path);

  const destArr = targetParent ? ((findNode(TREE, targetParent)||{}).children||[]) : TREE;
  const originalNames = destArr.map(n=>fsName(n.path));
  const destNames = originalNames.filter(n=>n!==workingName);
  let idx=destNames.length;
  if(anchorName){
    const ai=destNames.indexOf(anchorName);
    if(ai>=0) idx = anchorSide==='after' ? ai+1 : ai;
  }
  destNames.splice(idx, 0, workingName);
  if(sameParent && destNames.every((n,i)=>n===originalNames[i])) return; // sin cambio real

  let finalPath=src.path;
  if(!sameParent){
    const moved=await moveItem(src, targetParent);
    if(!moved) return;
    finalPath=moved;
  }
  await api('/api/notes/reorder', {folder:targetParent, order:destNames});
  if(!sameParent){
    const srcArr = sourceParent ? ((findNode(TREE, sourceParent)||{}).children||[]) : TREE;
    const srcNames = srcArr.map(n=>fsName(n.path)).filter(n=>n!==workingName);
    await api('/api/notes/reorder', {folder:sourceParent, order:srcNames});
    revealPath(finalPath);
  }
  await loadTree(); renderTabs();
  // Confirmación visual de dónde quedó (mismo patrón que el clic en una miga de pan):
  // útil sobre todo tras un move a una carpeta lejana/colapsada.
  setTimeout(()=>{
    const row=document.querySelector('.tree-row[data-path="'+cssEsc(finalPath)+'"]');
    if(!row) return;
    row.scrollIntoView({behavior:'smooth', block:'nearest'});
    row.classList.remove('flash-locate'); void row.offsetWidth; row.classList.add('flash-locate');
  }, 60);
}
// Mueve un elemento a otra carpeta y recoloca pestañas/historial/expandidos que
// referenciaran su ruta antigua (misma lógica que ya usa renameItem, extendida
// a subrutas completas porque mover una carpeta arrastra también a sus hijos).
async function moveItem(it, targetParent){
  if(!guardWrite()) return;
  if(dirty) await saveNow();   // evita reescribir la ruta antigua si se autoguarda después de moverla
  const res=await api('/api/notes/move', {path:it.path, target:targetParent});
  if(res.error){ alert(res.error); return null; }
  const oldPath=it.path, newPath=res.path;
  const remap = p => (p===oldPath || p.startsWith(oldPath+'/')) ? newPath + p.slice(oldPath.length) : p;
  const reopenPath = (current && (current.path===oldPath || current.path.startsWith(oldPath+'/'))) ? remap(current.path) : null;
  tabs.forEach(t=>{ t.path=remap(t.path); t.history=t.history.map(remap); });
  const remappedExpanded=new Set([...expanded].map(remap));
  expanded.clear(); remappedExpanded.forEach(p=>expanded.add(p)); persistExpanded();
  if(reopenPath) await openNote(reopenPath, undefined, {_fromTab:true});
  return newPath;
}

async function loadTree(){
  const res=await fetch('/api/notes/tree').then(r=>r.json()).catch(()=>null);
  if(!res) return;
  TREE=res.tree; FLAT=[]; BY_PATH=new Map(); BY_BASE=new Map(); flatten(TREE);
  // Cambió el índice (nuevos ficheros, renombrados…): el HTML cacheado del
  // preview puede tener wikilinks marcados como "missing" o rutas viejas.
  LP_HTML_CACHE.clear();
  renderTree(); flashSync();
}
// Carpetas de la raíz que NO se muestran en el árbol (sólo ocultas visualmente:
// el índice FLAT/BY_PATH/BY_BASE se construye con el árbol COMPLETO, así que los
// embeds ![[imagen.webp]] siguen resolviendo con findFileByName y las imágenes
// se ven igual en las notas). No filtrar nunca en el backend: build_tree() lo
// comparten la API v1 y el export/import de bóvedas.
const HIDDEN_ROOT_FOLDERS=new Set(['Adjuntos']);
function visibleTree(items){
  return (items||[]).filter(it=>!(it.type==='folder' && HIDDEN_ROOT_FOLDERS.has(it.path)));
}
function renderTree(){
  const tree=$('vault-tree');
  const q=($('vault-search-input').value||'').toLowerCase().trim();
  tree.innerHTML='';
  if(q){ renderSearchResults(tree, q); return; }
  const visible=visibleTree(TREE);
  if(!visible.length){ tree.innerHTML='<div class="tree-empty">Bóveda vacía.<br>Crea tu primera nota<br>o importa una bóveda.</div>'; return; }
  const frag=document.createDocumentFragment();
  buildTreeDOM(visible, frag, 0, '');
  tree.appendChild(frag);
}
// Una fila de resultado (opcionalmente con fragmento de texto resaltado).
function hitRow(it, snippetHtml, terms){
  const row=document.createElement('div');
  row.className='tree-row search-hit'+(it.type==='file'?' is-file':'')+((current&&current.path===it.path)?' active':'');
  const ico=it.type==='note'?iconNote:(IMG_EXT.includes(it.ext)?iconImg:iconFile);
  const dir=it.path.split('/').slice(0,-1).join('/');
  const sub=snippetHtml?`<span class="hit-snippet">${snippetHtml}</span>`:(dir?`<span class="hit-path">${esc(dir)}</span>`:'');
  // Mismo botón de "tres puntos" que en el árbol normal, para poder borrar /
  // imprimir / etc. desde los resultados de búsqueda.
  row.innerHTML=`${ico}<span class="hit-text"><span class="label">${esc(it.name)}</span>${sub}</span><button class="row-menu" aria-label="Opciones de ${esc(it.name)}">${iconDots}</button>`;
  row.setAttribute('tabindex','0');
  row.addEventListener('click', e=>{
    if(e.target.closest('.row-menu')) return;
    if(it.type==='note') openFromSearchHit(it.path, terms);
    else window.open(assetUrl(it.path),'_blank');
  });
  row.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();row.click();}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();
      const rows=[...document.querySelectorAll('#vault-tree .tree-row')];
      const i=rows.indexOf(row);const next=rows[i+(e.key==='ArrowDown'?1:-1)];if(next)next.focus();}});
  row.querySelector('.row-menu').addEventListener('click', e=>{
    e.stopPropagation();
    showCtxMenu(e, it);
  });
  row.addEventListener('contextmenu', e => { e.preventDefault(); showCtxMenu(e, it); });
  return row;
}
// Igual que el servidor: comillas dobles = frase literal, resto = términos.
function parseSearchTerms(q){
  return (q.match(/"[^"]*"|\S+/g)||[]).map(t=>t.replace(/^"|"$/g,'').trim()).filter(Boolean);
}
// Resalta sobre el TEXTO CRUDO y escapa después. Hacerlo al revés rompía
// entidades: buscar "amp" convertía `&amp;` en `&<mark>amp</mark>;`.
function hlTerms(text, terms){
  if(!terms.length) return esc(text);
  const re=new RegExp('('+terms.map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')+')','ig');
  let out='', last=0, m;
  while((m=re.exec(text))!==null){
    if(m[0].length===0){ re.lastIndex++; continue; }
    out+=esc(text.slice(last,m.index))+'<mark>'+esc(m[0])+'</mark>';
    last=m.index+m[0].length;
  }
  return out+esc(text.slice(last));
}
let searchSeq=0;
let searchAbort=null;
// Coincidencias por NOMBRE/ruta (instantáneo, cliente) + por CONTENIDO (servidor, async).
function renderSearchResults(tree, q){
  const terms=parseSearchTerms(q);
  // Solo buscamos NOTAS: excluimos imágenes, adjuntos y carpetas de los resultados.
  const nameMatches=FLAT.filter(f=>{if(f.type!=='note') return false; const hay=(f.name+' '+f.path).toLowerCase(); return terms.every(t=>hay.includes(t));});
  const namePaths=new Set(nameMatches.map(f=>f.path));
  const frag=document.createDocumentFragment();
  if(nameMatches.length){
    const lbl=document.createElement('div'); lbl.className='search-section'; lbl.textContent='Nombres ('+nameMatches.length+')'; frag.appendChild(lbl);
    nameMatches.slice(0,300).forEach(it=>frag.appendChild(hitRow(it, null, terms)));
  }
  const cwrap=document.createElement('div'); cwrap.id='content-results';
  cwrap.innerHTML='<div class="search-section">En el contenido <span class="search-spin">buscando…</span></div>';
  frag.appendChild(cwrap);
  tree.appendChild(frag);
  searchContent(q, namePaths);
}
async function searchContent(q, namePaths){
  const seq=++searchSeq;
  // El `seq` ya descartaba la respuesta vieja, pero el servidor seguía
  // buscando en las 1400 notas por cada tecla. Cortar la request anterior
  // evita ese trabajo duplicado (y que dos respuestas lleguen a la vez).
  if(searchAbort) searchAbort.abort();
  searchAbort=new AbortController();
  const signal=searchAbort.signal;
  const terms=parseSearchTerms(q);
  let data=null;
  try{ data=await fetch('/api/notes/search?q='+encodeURIComponent(q),{signal}).then(r=>r.json()); }catch(e){}
  if(seq!==searchSeq) return;                       // ignora respuestas obsoletas
  const wrap=$('content-results'); if(!wrap) return;
  const extra=((data&&data.results)||[]).filter(r=>!namePaths.has(r.path));
  if(!extra.length){ wrap.innerHTML = namePaths.size ? '' : '<div class="tree-empty">Sin resultados</div>'; return; }
  wrap.innerHTML='';
  const total=(data&&data.total)||extra.length;
  const lbl=document.createElement('div'); lbl.className='search-section';
  lbl.textContent='En el contenido ('+(total>extra.length ? extra.length+' de '+total : extra.length)+')';
  wrap.appendChild(lbl);
  extra.forEach(r=>wrap.appendChild(hitRow({type:'note', name:r.name, path:r.path}, hlTerms(r.snippet||'', terms), terms)));
}
function allFolderPaths(items, acc){ items.forEach(it=>{ if(it.type==='folder'){ acc.push(it.path); allFolderPaths(it.children||[], acc);} }); return acc; }
function expandAll(){ allFolderPaths(visibleTree(TREE), []).forEach(p=>expanded.add(p)); persistExpanded(); renderTree(); }
function collapseAll(){ expanded.clear(); persistExpanded(); renderTree(); }
function syncSearchClear(){ $('vault-search').classList.toggle('has-value', !!$('vault-search-input').value); }
function toggleSearch(force){
  const box=$('vault-search'); const show = (force!==undefined) ? force : box.classList.contains('hidden');
  box.classList.toggle('hidden', !show);
  $('btn-search').classList.toggle('on', show);
  $('btn-search').setAttribute('aria-pressed', show.toString());
  if(show){ $('vault-search-input').focus(); }
  else if($('vault-search-input').value){ $('vault-search-input').value=''; renderTree(); }
  syncSearchClear();
}

/* ════════════ Open / edit / save ════════════ */
/* Abrir una nota desde un resultado de búsqueda: limpia el input (para que el
   árbol vuelva a su vista normal), expande las carpetas padre, abre la nota y
   hace scroll + flash-locate en su fila del árbol. Sin esto, abrir un hit
   dejaba el árbol congelado mostrando los resultados y la nota abierta
   quedaba "escondida" en otra rama no expandida. */
async function openFromSearchHit(path, terms){
  const inp = $('vault-search-input');
  if(inp && inp.value){ inp.value=''; syncSearchClear(); }
  const folderParts = path.split('/').slice(0,-1);
  folderParts.forEach((_,i,a)=>expanded.add(a.slice(0,i+1).join('/')));
  persistExpanded();
  renderTree();
  await openNote(path, terms);
  setTimeout(()=>{
    const row=document.querySelector('.tree-row[data-path="'+cssEsc(path)+'"]');
    if(!row) return;
    row.scrollIntoView({behavior:'smooth',block:'center'});
    row.classList.remove('flash-locate'); void row.offsetWidth; row.classList.add('flash-locate');
  }, 80);
}
async function openNote(path, terms, opts){
  opts = opts || {};
  // Si la nota ya está en otra pestaña, conmutar a ella en lugar de duplicar (estilo Obsidian).
  if(!opts._fromTab){
    const dup = tabs.findIndex((t,i)=> i!==activeTabIdx && t.path===path);
    if(dup >= 0){ return switchToTab(dup); }
  }
  if(dirty) await saveNow();
  const res=await fetch('/api/notes/file?path='+encodeURIComponent(path)).then(r=>r.json());
  if(res.error){ if(opts.silent) return false; alert(res.error); loadTree(); return false; }
  current={path:res.path, name:res.name, content:res.content}; dirty=false;
  $('vault-empty').style.display='none'; $('vault-toolbar').style.display='flex'; $('vault-body').style.display='flex';
  const parts=res.path.split('/');
  const noteCrumb='<span class="crumb-note" data-path="'+esc(res.path)+'" title="Localizar en el árbol">'+esc(res.name)+'</span>';
  if(parts.length>1){const fp=parts.slice(0,-1);const ch=fp.map((seg,i)=>{const p=fp.slice(0,i+1).join('/');return '<span class="crumb crumb-link" data-path="'+esc(p)+'">'+esc(seg)+'</span>';}).join('<span class="crumb"> / </span>');$('vault-title').innerHTML=ch+'<span class="crumb"> / </span>'+noteCrumb;}else{$('vault-title').innerHTML=noteCrumb;}
  if(ED && viewMode==='edit'){
    ensureEditorContent();   // 5 líneas en blanco → espacio clicable bajo el último bloque
    // Restaurar el foco al editor tras ED.set para evitar la ventana de fuga
    // de foco que provoca pérdida del primer carácter al escribir rápido.
    try { ED.view.focus(); } catch(_){}
  } else {
    editorForPath=null;      // el editor se llenará sólo si se cambia a edición
  }
  dirty=false; clearTimeout(saveTimer);   // ED.set dispara onChange: ignora ese "cambio" inicial (no es edición del usuario)
  setStatus('Guardado', true);
  applyViewMode();   // respeta el modo elegido (lectura por defecto) al abrir la nota
  document.querySelectorAll('.tree-row.active').forEach(r=>r.classList.remove('active'));
  const row=document.querySelector(`.tree-row[data-path="${cssEsc(path)}"]`); if(row) row.classList.add('active');
  if(window.innerWidth<760) closeSidebarMobile();
  if(ED) ED.view.scrollDOM.scrollTop=0;
  // Venido de un resultado de búsqueda: abre la lupa con el término más
  // específico. Antes sólo se movía el cursor de CodeMirror en modo edición,
  // así que en lectura (la vista por defecto) no se veía ningún resaltado.
  if(terms && terms.length) showNoteFindFor(terms.slice().sort((a,b)=>b.length-a.length)[0]);
  // Pestañas: actualizar la activa (o crear la primera) con esta ruta.
  if(activeTabIdx < 0 || tabs.length === 0){ tabs.push({path:res.path, history:[], idx:-1}); activeTabIdx = 0; }
  else { tabs[activeTabIdx].path = res.path; }
  pushHistory(res.path);
  renderTabs();
  updateNavButtons();
  return true;
}
/* ════════════ Pestañas con historial por pestaña (estilo Obsidian) ════════════ */
const tabs = [];          // [{path, history:[paths], idx:int}]
let activeTabIdx = -1;
let navSuppress = false;
let focusActiveTab = false;
function activeTab(){ return tabs[activeTabIdx] || null; }
function updateNavButtons(){
  const back=$('btn-nav-back'), fwd=$('btn-nav-fwd'); const t=activeTab();
  if(back) back.disabled = !t || t.idx <= 0;
  if(fwd)  fwd.disabled  = !t || t.idx >= t.history.length - 1;
}
function pushHistory(path){
  if(navSuppress) return;
  const t = activeTab(); if(!t) return;
  if(t.history[t.idx] === path) return;
  t.history.length = t.idx + 1;
  t.history.push(path);
  t.idx = t.history.length - 1;
}
async function navStep(delta){
  const t = activeTab(); if(!t) return;
  const target = t.idx + delta;
  if(target < 0 || target >= t.history.length) return;
  navSuppress = true;
  t.idx = target;
  try { await openNote(t.history[target], undefined, {_fromTab:true}); }
  finally { navSuppress = false; updateNavButtons(); }
}
function tabNameFromPath(p){ return (p.split('/').pop() || p).replace(/\.md$/i, ''); }
const TABS_STORAGE_KEY = 'vault-tabs-state';
function saveTabsState(){
  try{
    localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify({
      tabs: tabs.map(t => ({path: t.path})),
      activeTabIdx
    }));
  }catch(_){}
}
async function restoreTabsState(){
  let s; try{ s = JSON.parse(localStorage.getItem(TABS_STORAGE_KEY)||'null'); }catch(_){}
  if(!s || !Array.isArray(s.tabs) || s.tabs.length === 0) return;
  // Rehidrata pestañas (sin cargar contenido aún).
  for(const t of s.tabs) if(t && t.path) tabs.push({path:t.path, history:[], idx:-1});
  if(!tabs.length) return;
  let target = Math.max(0, Math.min(s.activeTabIdx|0, tabs.length-1));
  activeTabIdx = target;
  renderTabs();
  // Intenta abrir la pestaña activa; si la nota ya no existe, ciérrala y prueba con la siguiente.
  while(tabs.length){
    const ok = await openNote(tabs[activeTabIdx].path, undefined, {silent:true, _fromTab:true});
    if(ok) break;
    tabs.splice(activeTabIdx, 1);
    if(!tabs.length){ activeTabIdx = -1; renderTabs(); return; }
    activeTabIdx = Math.min(activeTabIdx, tabs.length-1);
    renderTabs();
  }
}
function renderTabs(){
  const bar = $('tab-bar'); if(!bar) return;
  saveTabsState();
  if(tabs.length <= 1){ bar.classList.remove('show'); bar.innerHTML=''; return; }
  bar.setAttribute('role','tablist'); bar.setAttribute('aria-label','Notas abiertas');
  bar.classList.add('show'); bar.innerHTML='';
  tabs.forEach((t, i)=>{
    const el = document.createElement('div');
    el.className = 'tab-item' + (i === activeTabIdx ? ' active' : '');
    el.title = t.path;
    el.setAttribute('role','tab');
    el.setAttribute('aria-selected',(i===activeTabIdx).toString());
    el.setAttribute('tabindex',i===activeTabIdx?'0':'-1');
    el.innerHTML = `<span class="tab-name">${esc(tabNameFromPath(t.path))}</span><span class="tab-close" title="Cerrar pestaña" aria-label="Cerrar pestaña">×</span>`;
    el.addEventListener('click', e=>{
      if(e.target.closest('.tab-close')){ e.stopPropagation(); closeTab(i); return; }
      if(i !== activeTabIdx) switchToTab(i);
    });
    el.addEventListener('mousedown', e=>{ if(e.button===1){ e.preventDefault(); closeTab(i); } });
    el.addEventListener('keydown', e=>{
      if(e.key==='ArrowLeft'){e.preventDefault();if(i>0){focusActiveTab=true;switchToTab(i-1);}}
      if(e.key==='ArrowRight'){e.preventDefault();if(i<tabs.length-1){focusActiveTab=true;switchToTab(i+1);}}
      // Delete sin modificador no cierra pestaña (confuso con navegación del navegador)
    });
    bar.appendChild(el);
  });
  if(focusActiveTab){focusActiveTab=false;setTimeout(()=>bar.querySelector('.tab-item.active')?.focus(),30);}
}
async function switchToTab(idx){
  if(idx < 0 || idx >= tabs.length) return;
  activeTabIdx = idx;
  navSuppress = true;                       // cambiar de pestaña no añade entrada al historial
  try {
    const ok = await openNote(tabs[idx].path, undefined, {silent:true, _fromTab:true});
    if(!ok){ /* nota ya no existe en disco → cerrar pestaña rota silenciosamente */
      tabs.splice(idx, 1);
      if(tabs.length === 0){
        activeTabIdx = -1; current=null; dirty=false;
        $('vault-toolbar').style.display='none'; $('vault-body').style.display='none'; $('vault-empty').style.display='flex';
        document.querySelectorAll('.tree-row.active').forEach(r=>r.classList.remove('active'));
        renderTabs();
      } else {
        activeTabIdx = Math.min(idx, tabs.length - 1);
        renderTabs();
        await openNote(tabs[activeTabIdx].path, undefined, {silent:true, _fromTab:true});
      }
    }
  } finally {
    navSuppress = false;
    updateNavButtons();
  }
}
async function openInNewTab(path){
  const ex = tabs.findIndex(t => t.path === path);
  if(ex >= 0) return switchToTab(ex);
  tabs.push({path, history:[], idx:-1});
  activeTabIdx = tabs.length - 1;
  renderTabs();
  return openNote(path);
}
async function closeTab(idx){
  const wasActive = idx === activeTabIdx;
  if(wasActive && dirty) await saveNow();                 // no perder edits al cerrar la pestaña activa
  tabs.splice(idx, 1);
  if(tabs.length === 0){
    closeNoteFind();   // no dejar el panel flotando sin nota abierta
    activeTabIdx = -1; current = null; dirty = false;
    $('vault-toolbar').style.display='none'; $('vault-body').style.display='none'; $('vault-empty').style.display='flex';
    document.querySelectorAll('.tree-row.active').forEach(r=>r.classList.remove('active'));
    renderTabs(); return;
  }
  if(wasActive){
    activeTabIdx = Math.min(idx, tabs.length - 1);
    renderTabs();
    await openNote(tabs[activeTabIdx].path);
  } else {
    if(activeTabIdx > idx) activeTabIdx--;
    renderTabs();
  }
}

// Un resultado del buscador general abre la lupa de la nota con ese término.
// Funciona igual en lectura (marcas <mark>) y en edición (decoraciones CM).
function showNoteFindFor(q){
  if(!q || !nfEls()) return;
  if(!NF.open) toggleNoteFind(true);
  if(!NF.open) return;
  NF.input.value=q; NF.q=q; NF.index=0;
  nfApply(true);
}
// Renderiza una nota en el pane oculto exactamente como la vería el Chromium
// del servidor (KaTeX, código, imágenes incrustadas como data-URI, columnas
// anchas marcadas si `opts.landscape`) y devuelve el HTML final. `exportNotePDF`
// y la vista del editor reusan exactamente estos mismos pasos sin duplicarlos.
async function prepareExportHtml(it, opts){
  opts = opts || {};
  if(!current || current.path!==it.path){ await openNote(it.path); await new Promise(r=>setTimeout(r,150)); }
  const pp=$('print-pane');
  pp.innerHTML=renderMarkdown(editorText()); postProcess(pp,0,{noLazy:true});
  await new Promise(r=>setTimeout(r,250));   // deja que rendericen KaTeX / imágenes
  // Las imágenes del vault se sirven con sesión y el Chromium que IMPRIME no la
  // tiene (corre sin cookies y con `script-src 'none'` en el propio documento,
  // ver `_document()` en pdf.py), así que se incrustan como data-URI antes de
  // mandar el HTML.
  await Promise.all(Array.from(pp.querySelectorAll('img')).map(async img=>{
    const src=img.getAttribute('src')||'';
    if(!src || src.startsWith('data:')) return;
    try{
      const r=await fetch(src); if(!r.ok) return;
      const blob=await r.blob();
      img.setAttribute('src', await new Promise((res,rej)=>{const fr=new FileReader();fr.onload=()=>res(fr.result);fr.onerror=rej;fr.readAsDataURL(blob);}));
      // Cambiar `src` no actualiza `naturalWidth` al momento: hasta que el
      // navegador decodifica la nueva `data:` URI, sigue devolviendo las
      // medidas de la imagen ANTERIOR (comprobado). Con la misma imagen de
      // siempre no se nota, pero si la carga original no había terminado a
      // tiempo (250ms más arriba), `markWideBlocks` mediría 0 y una imagen
      // grande de verdad se quedaría encogida en la columna en vez de
      // ensancharse. `decode()` espera a que la nueva imagen esté lista.
      if(!img.complete) await img.decode().catch(()=>{});
    }catch(_){}
  }));
  if(opts.landscape) markWideBlocks(pp);
  return pp.innerHTML;
}

// Exporta una nota a PDF imprimiendo su vista previa renderizada (máxima fidelidad:
// KaTeX, código, imágenes, callouts…). `opts` = {dark, theme, landscape}:
// `theme` es el id de una plantilla HTML+CSS propia, y manda sobre `dark`.
async function exportNotePDF(it, opts){
  opts = opts || {};
  setStatus('Generando PDF…', false);
  const pp=$('print-pane');
  try{
    const html = await prepareExportHtml(it, opts);
    const base=(((current&&current.name)||it.name||'nota')).replace(/\.md$/i,'');
    // Sólo el NOMBRE de la nota, nunca su ruta: el PDF lo leen alumnos y
    // clientes, que no tienen por qué ver cómo está organizada la bóveda.
    const res=await fetch('/api/notes/pdf',{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRFToken':CSRF},
      body:JSON.stringify({html, title:base, dark:!!opts.dark,
                           theme:opts.theme||null, landscape:!!opts.landscape})});
    if(!res.ok) throw new Error('http '+res.status);
    const blob=await res.blob();
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a'); a.href=url; a.download=(base||'nota')+'.pdf';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 5000);
    setStatus('PDF generado', true);
  }catch(e){
    setStatus('Error al generar el PDF', false);
  }finally{
    pp.innerHTML='';
  }
}

// Exporta una nota a un .docx nativo, tal cual y sin tema: a diferencia del
// PDF no abre ningún modal de estilos ni pasa por Chromium en el servidor
// (ver `notes_doc`/`worddoc.py`) — reutiliza el mismo HTML ya renderizado
// (`prepareExportHtml`, el de siempre: KaTeX, código, imágenes incrustadas)
// y el servidor lo convierte directo a OOXML, para que Word/LibreOffice/
// Google Docs lo abran con su aspecto por defecto en vez del de una
// plantilla de la app.
async function exportNoteDoc(it){
  setStatus('Generando documento…', false);
  const pp=$('print-pane');
  try{
    const html = await prepareExportHtml(it, {});
    const base=(((current&&current.name)||it.name||'nota')).replace(/\.md$/i,'');
    const res=await fetch('/api/notes/doc',{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRFToken':CSRF},
      body:JSON.stringify({html, title:base})});
    if(!res.ok) throw new Error('http '+res.status);
    const blob=await res.blob();
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a'); a.href=url; a.download=(base||'nota')+'.docx';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 5000);
    setStatus('Documento generado', true);
  }catch(e){
    setStatus('Error al generar el documento', false);
  }finally{
    pp.innerHTML='';
  }
}

// Exporta todas las imágenes de la nota a un .zip (cada una como .png):
// mismo HTML ya renderizado que exportNoteDoc (prepareExportHtml, imágenes
// del vault incrustadas) — el servidor (notes_images/imagesexport.py) sólo
// recorta los <img src="data:..."> y reconvierte cada uno a PNG.
async function exportNoteImages(it){
  setStatus('Generando zip de imágenes…', false);
  const pp=$('print-pane');
  try{
    const html = await prepareExportHtml(it, {});
    const base=(((current&&current.name)||it.name||'nota')).replace(/\.md$/i,'');
    const res=await fetch('/api/notes/images',{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRFToken':CSRF},
      body:JSON.stringify({html, title:base})});
    if(!res.ok) throw new Error('http '+res.status);
    const blob=await res.blob();
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a'); a.href=url; a.download=(base||'nota')+'-imagenes.zip';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 5000);
    setStatus('Zip de imágenes generado', true);
  }catch(e){
    setStatus('Error al exportar las imágenes', false);
  }finally{
    pp.innerHTML='';
  }
}

/* En apaisado el cuerpo va a dos columnas (~12,8 cm cada una). Lo que no cabe
   ahí dentro se marca para que el PDF lo saque a ancho completo. Se decide en
   el navegador porque es el único sitio donde el contenido ya está medido: el
   servidor recibe HTML, no cajas. Sólo se marcan hijos DIRECTOS del cuerpo —
   `column-span:all` no es fiable en elementos anidados—, así que un bloque
   ancho dentro de una lista o una cita se queda en su columna.
   Umbrales en píxeles CSS: una columna del PDF son ~480px a 96 ppp. */
const WIDE_PX = 480;          // no cabe en una columna
const WIDE_IMG_PX = 900;      // imagen grande de verdad (una captura, no un icono)
const WIDE_CODE_COLS = 62;    // caracteres por línea antes de que el código apriete
function markWideBlocks(pane){
  const needsWidth = el => {
    // Los elementos SVG (los diagramas de Mermaid) devuelven `tagName` en
    // minúsculas aunque estén en un documento HTML: se normaliza.
    const tag = (el.tagName || '').toUpperCase();
    if(tag==='IMG') return el.naturalWidth > WIDE_IMG_PX;
    if(tag==='PRE') return (el.textContent||'').split('\n').some(l => l.length > WIDE_CODE_COLS);
    if(tag==='TABLE' || tag==='SVG' || el.classList.contains('katex-display'))
      return el.getBoundingClientRect().width > WIDE_PX;
    return false;
  };
  // `column-span:all` sólo surte efecto en cajas de bloque: una <table> (que
  // es `display:table`) o un <img>/<svg> sueltos (que son inline por defecto)
  // se quedan en su columna aunque lleven la clase, así que se envuelven en
  // un div y es el div el que se ensancha. Un <svg> de Mermaid normalmente ya
  // llega envuelto en su propio <div class="mermaid"> (ver `postProcess`) y
  // no necesita este paso, pero un SVG pegado a mano en la nota como HTML
  // crudo sí puede llegar suelto — cubrir el caso general es más barato que
  // confiar en que siempre venga envuelto.
  const NEEDS_WRAP = new Set(['TABLE', 'IMG', 'SVG']);
  const mark = block => {
    // Mismo aviso que en `needsWidth`: un <svg> devuelve tagName en minúsculas.
    if(!NEEDS_WRAP.has((block.tagName || '').toUpperCase())){ block.classList.add('pdf-wide'); return; }
    const wrap = document.createElement('div');
    wrap.className = 'pdf-wide';
    block.parentNode.insertBefore(wrap, block);
    wrap.appendChild(block);
  };
  // Dos pasadas: primero MEDIR todos los bloques y después envolverlos. Intercalar
  // inserciones del <div class="pdf-wide"> con `getBoundingClientRect()` obligaba
  // a Chromium a recalcular el layout en cada bloque (notas largas = cientos de ms).
  const measured = Array.from(pane.children).filter(block=>{
    const candidates = [block, ...block.querySelectorAll('img,pre,table,svg,.katex-display')];
    return candidates.some(needsWidth);
  });
  measured.forEach(mark);
  // Chromium no reparte bien un tramo de dos columnas MUY corto metido entre
  // dos bloques que ya ocupan todo el ancho: en vez de ensanchar el segundo
  // bloque, lo encoge a una columna como si no llevara `pdf-wide` (comprobado
  // imprimiendo de verdad — con una foto pequeña y un pie de foto entre dos
  // capturas grandes, la segunda captura salía encogida en vez de a toda
  // anchura). Un hueco que ya es "ligero" de por sí —poco texto, o trae su
  // propia imagen/tabla/código— se ensancha también: es mejor que ese hueco
  // ocupe toda la anchura a que Chromium rompa el bloque de después. Un hueco
  // con párrafos de verdad no se toca, para no perder las dos columnas donde
  // sí aportan.
  // Un bloque con imagen/tabla/tabla/código cuenta como "corto" aunque su
  // texto sea mínimo (el pie de una foto), porque lo que pesa es el hueco
  // visual que deja, no las letras. Un bloque de solo texto, en cambio, tiene
  // que ser realmente breve —una frase suelta tipo "Respuesta:"— para no
  // tragarse un párrafo normal que ya lee bien en dos columnas.
  const GAP_TEXT_LIMIT = 80;
  const isLightweight = el => !!el.querySelector('img,svg,table,pre') ||
    (el.textContent || '').length <= GAP_TEXT_LIMIT;
  const all = Array.from(pane.children);   // ya con los <div class="pdf-wide"> que envuelven tablas/imágenes
  let i = 0;
  while(i < all.length){
    if(all[i].classList.contains('pdf-wide')){ i++; continue; }
    let j = i;
    while(j < all.length && !all[j].classList.contains('pdf-wide')) j++;
    if(i > 0 && j < all.length && all.slice(i, j).every(isLightweight)){
      for(let k=i;k<j;k++) all[k].classList.add('pdf-wide');
    }
    i = j;
  }
}

/* ════════════ Modal de exportación a PDF (estilos y temas propios) ════════════
   Dos estilos de serie (claro y oscuro) y los temas que escriba el usuario: un
   tema es una plantilla HTML+CSS con un `{{ contenido }}` donde entra la nota,
   así que el aspecto del PDF no está limitado a las opciones que se nos hayan
   ocurrido. Los temas viven en el servidor (`/api/notes/themes`), valen para
   cualquier nota y desde cualquier dispositivo. */
let PDF_THEMES = [];         // temas cargados del servidor (sin el HTML)
let PDF_STARTER = '';        // plantilla de ejemplo que manda el servidor
let pdfItem = null;          // nota que se va a exportar
let pdfChoice = localStorage.getItem('cogny-pdf-style') || 'light';
let pdfLandscape = localStorage.getItem('cogny-pdf-orient') === 'landscape';
let themeEditing = null;     // tema en edición (null = nuevo)

function themeById(id){ return PDF_THEMES.find(t=>t.id===id) || null; }
function themeImgSrc(img){ return '/api/notes/themes/image?image='+img.id; }

// Miniatura de la página resultante (mismas proporciones que un A4, y en
// apaisado con las dos columnas que de verdad va a llevar el PDF). Con tema,
// `o.accent` (ver `accent_colors` en themes.py) pinta la cabecera y el
// título con los colores reales de esa plantilla, para distinguir las
// tarjetas de un vistazo en vez de que todas salgan iguales.
function pdfThumb(o){
  const col = '<i></i><i></i><i></i><i class="s"></i><i></i><i></i>';
  const body = pdfLandscape
    ? `<div class="pdf-thumb-body"><i class="t span"></i>
         <div class="pdf-thumb-cols"><div>${col}</div><div>${col}</div></div></div>`
    : `<div class="pdf-thumb-body"><i class="t"></i>${col}<i class="s"></i></div>`;
  const chrome = o.themed ? '<div class="pdf-thumb-hd"><em></em></div>' : '';
  const foot = o.themed ? '<div class="pdf-thumb-ft"></div>' : '';
  const accent = o.accent || [];
  const vars = accent.length
    ? `--tacc:${esc(accent[0])};${accent[1]?`--tacc2:${esc(accent[1])};`:''}`
    : '';
  const style = vars ? ` style="${vars}"` : '';
  return `<div class="pdf-thumb${o.dark?' dark':''}${pdfLandscape?' land':''}"${style}>
    ${chrome}${body}${foot}</div>`;
}

const ICO_PENCIL = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';

function renderPdfCards(){
  const cards = [
    {key:'light', name:'Original', sub:'Estilo base',  thumb:{}},
    {key:'dark',  name:'Oscuro',   sub:'Hoja negra',   thumb:{dark:true}},
  ];
  PDF_THEMES.forEach(t=>cards.push({
    key:'t'+t.id, name:t.name, theme:t,
    sub: t.images.length ? t.images.length+(t.images.length===1?' imagen':' imágenes') : 'HTML + CSS',
    thumb:{themed:true, dark:!!t.dark, accent:t.accent},
  }));
  if(!cards.some(c=>c.key===pdfChoice)) pdfChoice='light';
  let html = cards.map(c=>`
    <div class="pdf-card${c.key===pdfChoice?' sel':''}" data-style="${c.key}" role="radio"
         tabindex="${c.key===pdfChoice?'0':'-1'}" aria-checked="${c.key===pdfChoice}">
      ${pdfThumb(c.thumb)}
      <span class="pdf-card-name">${esc(c.name)}</span>
      <span class="pdf-card-sub">${esc(c.sub)}</span>
      ${c.theme&&CAN_WRITE?`<button class="pdf-card-edit" data-edit="${c.theme.id}" title="Editar el tema" aria-label="Editar el tema ${esc(c.theme.name)}">${ICO_PENCIL}</button>`:''}
    </div>`).join('');
  if(CAN_WRITE) html += `<button class="pdf-card pdf-card-new" id="pdf-new-theme">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>Nuevo tema</button>`;
  const box = $('pdf-styles');
  box.innerHTML = html;
  box.querySelectorAll('.pdf-card[data-style]').forEach(el=>{
    el.addEventListener('click', ev=>{
      const edit = ev.target.closest('[data-edit]');
      if(edit){ openThemeEditor(themeById(+edit.dataset.edit)); return; }
      pdfChoice = el.dataset.style; localStorage.setItem('cogny-pdf-style', pdfChoice); renderPdfCards();
    });
    el.addEventListener('keydown', ev=>{
      if(ev.key===' '||ev.key==='Enter'){ ev.preventDefault(); el.click(); }
    });
  });
  const nt = $('pdf-new-theme');
  if(nt) nt.addEventListener('click', ()=>openThemeEditor(null));
  renderPdfOrient();
}

function renderPdfOrient(){
  $('pdf-orient').querySelectorAll('button').forEach(btn=>{
    const on = (btn.dataset.orient==='landscape') === pdfLandscape;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', on);
  });
  $('pdf-orient-hint').style.display = pdfLandscape ? '' : 'none';
}

async function loadThemes(){
  try{
    const res = await fetch('/api/notes/themes').then(r=>r.json());
    PDF_THEMES = res.themes || [];
    PDF_STARTER = res.starter || '';
  }catch(e){ PDF_THEMES = []; }
}

function closePdfModal(){ $('pdf-modal').classList.remove('show'); pdfItem=null; }

async function openPdfModal(it){
  pdfItem = it;
  showPdfPane('pick');
  $('pdf-note-name').textContent = it && it.name ? '«'+it.name.replace(/\.md$/i,'')+'»' : '';
  $('pdf-modal').classList.add('show');
  renderPdfCards();          // pinta ya con lo que hubiera cacheado
  await loadThemes();
  if(pdfItem) renderPdfCards();
}

function showPdfPane(which){
  const editing = which==='edit';
  $('pdf-pane-pick').style.display = editing ? 'none' : '';
  $('pdf-pane-edit').style.display = editing ? '' : 'none';
  $('pdf-modal').querySelector('.pdf-modal').classList.toggle('editing', editing);
}

/* ── Editor de temas (la plantilla HTML+CSS) ── */
async function openThemeEditor(theme){
  if(!guardWrite()) return;
  themeError('');
  themeEditing = theme || null;
  $('pdf-edit-title').textContent = theme ? 'Editar tema' : 'Nuevo tema';
  $('theme-name').value = theme ? theme.name : '';
  $('theme-delete').style.display = theme ? '' : 'none';
  $('theme-html').value = theme ? '' : PDF_STARTER;
  showPdfPane('edit');
  renderThemeImages();
  if(theme){
    // El HTML de la plantilla no viaja en el listado (son 120 KB por tema):
    // se pide sólo al abrirla para editar.
    try{
      const res = await fetch('/api/notes/themes?id='+theme.id).then(r=>r.json());
      if(res.theme){ themeEditing = res.theme; $('theme-html').value = res.theme.html || ''; renderThemeImages(); }
    }catch(e){ themeError('No se pudo cargar la plantilla'); }
  }
  setTimeout(()=>$(theme ? 'theme-html' : 'theme-name').focus(), 30);
}

function renderThemeImages(){
  const imgs = (themeEditing && themeEditing.images) || [];
  const box = $('theme-imgs');
  box.innerHTML = imgs.map(img=>`
    <div class="theme-img" title="Insertar {{ img:${esc(img.name)} }}">
      <img src="${esc(themeImgSrc(img))}" alt="">
      <code data-ins="{{ img:${esc(img.name)} }}">${esc(img.name)}</code>
      <button type="button" data-del="${img.id}" aria-label="Eliminar la imagen ${esc(img.name)}">&#215;</button>
    </div>`).join('') || '<p class="theme-empty">Todavía no hay imágenes.</p>';
  $('theme-img-count').textContent = imgs.length ? '('+imgs.length+')' : '';
  const saved = !!(themeEditing && themeEditing.id);
  $('theme-add-img').disabled = !saved;
  $('theme-img-hint').textContent = saved
    ? 'Se incrustan en el PDF. Pulsa el nombre para insertar su marcador.'
    : 'Guarda el tema antes de subir imágenes.';
  box.querySelectorAll('[data-del]').forEach(b=>b.addEventListener('click', async ()=>{
    const res = await api('/api/notes/themes/image/delete', {image:+b.dataset.del});
    if(res.theme){ themeEditing = Object.assign(themeEditing||{}, res.theme); renderThemeImages(); }
  }));
}

// Inserta texto en la posición del cursor de la plantilla (marcadores).
function insertInTemplate(text){
  const ta = $('theme-html');
  const start = ta.selectionStart, end = ta.selectionEnd;
  ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
  ta.selectionStart = ta.selectionEnd = start + text.length;
  ta.focus();
}

function themeError(msg){
  const box = $('theme-error');
  box.textContent = msg || '';
  box.style.display = msg ? '' : 'none';
}

async function saveTheme(){
  const name = $('theme-name').value.trim();
  const html = $('theme-html').value;
  if(!name){ themeError('Ponle un nombre al tema'); $('theme-name').focus(); return; }
  const btn = $('theme-save'); btn.disabled = true; themeError('');
  try{
    const res = await api('/api/notes/themes/save',
                          {id: themeEditing && themeEditing.id, name, html});
    if(res.error){ themeError(res.error); return; }
    themeEditing = res.theme;
    await loadThemes();
    pdfChoice = 't'+res.theme.id; localStorage.setItem('cogny-pdf-style', pdfChoice);
    showPdfPane('pick'); renderPdfCards();
  }catch(e){
    themeError('No se pudo guardar el tema');
  }finally{ btn.disabled = false; }
}

function deleteThemeFromEditor(){
  if(!themeEditing || !themeEditing.id) return;
  const t = themeEditing;
  showConfirmDialog('Eliminar tema', `¿Eliminar el tema «${t.name}»? Los PDF ya exportados no cambian.`,
    'Sí, eliminar', async ()=>{
      await api('/api/notes/themes/delete', {id:t.id});
      if(pdfChoice==='t'+t.id){ pdfChoice='light'; localStorage.setItem('cogny-pdf-style', pdfChoice); }
      await loadThemes();
      showPdfPane('pick'); renderPdfCards();
    });
}

// Vista previa: imprime una nota de muestra con la plantilla TAL COMO ESTÁ en
// el editor, sin guardarla — afinar un tema es prueba y error.
async function previewTheme(){
  const btn = $('theme-preview'); btn.disabled = true; themeError('');
  const old = btn.textContent; btn.textContent = 'Generando…';
  try{
    const res = await fetch('/api/notes/themes/preview', {method:'POST',
      headers:{'Content-Type':'application/json','X-CSRFToken':CSRF},
      body:JSON.stringify({id: themeEditing && themeEditing.id,
                           html: $('theme-html').value, landscape: pdfLandscape})});
    if(!res.ok){
      let msg = 'No se pudo generar la vista previa';
      try{ msg = (await res.json()).error || msg; }catch(_){}
      themeError(msg); return;
    }
    const url = URL.createObjectURL(await res.blob());
    window.open(url, '_blank', 'noopener');
    setTimeout(()=>URL.revokeObjectURL(url), 30000);
  }catch(e){
    themeError('No se pudo generar la vista previa');
  }finally{ btn.disabled = false; btn.textContent = old; }
}

async function uploadThemeImage(file){
  if(!file || !themeEditing || !themeEditing.id) return;
  if(file.size > 2*1024*1024){ themeError('La imagen no puede pasar de 2 MB'); return; }
  themeError('');
  const fd = new FormData();
  fd.append('id', themeEditing.id); fd.append('file', file); fd.append('name', file.name);
  try{
    const res = await fetch('/api/notes/themes/image/upload', {method:'POST', body:fd}).then(r=>r.json());
    if(res.error){ themeError(res.error); return; }
    themeEditing = Object.assign(themeEditing, res.theme);
    renderThemeImages();
  }catch(e){ themeError('No se pudo subir la imagen'); }
}

/* ── Cableado del modal ── */
$('pdf-cancel').addEventListener('click', closePdfModal);
$('pdf-modal').addEventListener('click', e=>{ if(e.target===$('pdf-modal')) closePdfModal(); });
$('pdf-go').addEventListener('click', ()=>{
  const it = pdfItem; if(!it) return;
  const theme = pdfChoice.startsWith('t') ? +pdfChoice.slice(1) : null;
  closePdfModal();
  exportNotePDF(it, {dark: pdfChoice==='dark', theme, landscape: pdfLandscape});
});
$('pdf-orient').addEventListener('click', e=>{
  const btn = e.target.closest('button'); if(!btn) return;
  pdfLandscape = btn.dataset.orient==='landscape';
  localStorage.setItem('cogny-pdf-orient', pdfLandscape ? 'landscape' : 'portrait');
  renderPdfCards();   // las miniaturas cambian de forma con la orientación
});
$('theme-back').addEventListener('click', ()=>{ showPdfPane('pick'); renderPdfCards(); });
$('theme-save').addEventListener('click', saveTheme);
$('theme-delete').addEventListener('click', deleteThemeFromEditor);
$('theme-preview').addEventListener('click', previewTheme);
$('theme-reset').addEventListener('click', ()=>{
  showConfirmDialog('Plantilla de ejemplo',
    'Se sustituirá lo que hay en el editor por la plantilla de ejemplo comentada. El tema guardado no cambia hasta que pulses Guardar.',
    'Sí, sustituir', ()=>{ $('theme-html').value = PDF_STARTER; $('theme-html').focus(); });
});
$('theme-add-img').addEventListener('click', ()=>$('theme-img-file').click());
$('theme-img-file').addEventListener('change', e=>{ uploadThemeImage(e.target.files[0]); e.target.value=''; });
// Los marcadores (y los nombres de imagen) se insertan pulsándolos.
$('pdf-pane-edit').addEventListener('click', e=>{
  const chip = e.target.closest('code[data-ins]');
  if(chip) insertInTemplate(chip.dataset.ins);
});
// Tab dentro de la plantilla indenta, no salta de campo: es un editor de código.
$('theme-html').addEventListener('keydown', e=>{
  if(e.key!=='Tab' || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  insertInTemplate('  ');
});

function cssEsc(s){return (window.CSS&&CSS.escape)?CSS.escape(s):s.replace(/["\\]/g,'\\$&');}
// Renderiza UN bloque de markdown dentro del editor live-preview (reutiliza todo
// el pipeline: marked + KaTeX + resaltado + callouts + embeds/imágenes).
function scheduleLPFlush(){
  if(lpFlushScheduled || !LP_PENDING.size) return;
  lpFlushScheduled=true;
  const run=()=>{
    lpFlushScheduled=false;
    const start=performance.now();
    for(const el of [...LP_PENDING]){
      LP_PENDING.delete(el);
      if(!el.isConnected) continue;
      try{ postProcess(el,0,{deferHighlight:true}); }catch(_){}
      if(performance.now()-start>8 && LP_PENDING.size) break;
    }
    if(LP_PENDING.size) scheduleLPFlush();
  };
  if(window.requestIdleCallback) requestIdleCallback(run, {timeout:150});
  else requestAnimationFrame(run);
}
function renderBlockLP(src, container){
  let html=LP_HTML_CACHE.get(src);
  if(html===undefined){
    html=renderMarkdown(src);
    LP_HTML_CACHE.set(src, html);
    if(LP_HTML_CACHE.size>LP_CACHE_MAX) LP_HTML_CACHE.delete(LP_HTML_CACHE.keys().next().value);
  }
  container.innerHTML=html;
  // Reservar el hueco de las imágenes ya en este tick (con las dims del
  // servidor). El resto del adorno (hljs, callouts, wikilinks, Mermaid…) se
  // reparte entre varios idle callbacks: antes corría dentro de ED.set.
  container.querySelectorAll('img').forEach(img=>{
    const s=img.getAttribute('src')||'';
    if(!/^(https?:|data:|\/)/.test(s)){
      const f=findFileByName(decodeURIComponent(s)); if(f) img.src=assetUrl(f.path);
    }
    applyImgDimHint(img);
  });
  LP_PENDING.add(container); scheduleLPFlush();
}
// Lightbox: ver una imagen en grande (móvil y escritorio).
function openLightbox(src){ const lb=$('img-lightbox'); lb.querySelector('img').src=src; lb.classList.add('show'); lb.setAttribute('aria-hidden','false'); }
function closeLightbox(){ const lb=$('img-lightbox'); lb.classList.remove('show'); lb.setAttribute('aria-hidden','true'); lb.querySelector('img').removeAttribute('src'); }
function setStatus(t,saved){const el=$('vault-status'); el.textContent=t; el.classList.toggle('saved',!!saved);}
function onEdit(){ dirty=true; setStatus('Editando…',false);
  clearTimeout(saveTimer); saveTimer=setTimeout(saveNow,900);
  nfRefresh({debounce:true});   // la lupa sigue al texto mientras se escribe
}
async function saveNow(){
  if(!CAN_WRITE){ dirty=false; return; }
  if(!current||!dirty) return; clearTimeout(saveTimer);
  const content=editorText().replace(/\n+$/, ''); current.content=content; dirty=false; setStatus('Guardando…',false);
  const res=await api('/api/notes/save',{path:current.path, content});
  if(res.success){ EMBED_FETCH_CACHE.delete(current.path); setStatus('Guardado', true); }
  else { setStatus('Error al guardar',false); dirty=true; }
}

/* ════════════ Modo lectura / edición ════════════ */
/* 'read' = nota renderizada (bonita, sin editar) · 'edit' = editor CodeMirror.
   Por defecto las notas se abren en lectura; la preferencia se recuerda. */
let viewMode = CAN_WRITE ? (localStorage.getItem('cogny-view-mode') || 'read') : 'read';
// Fracción de scroll (0..1) a restaurar en el modo que se va a mostrar, o null
// para ir al principio (abrir una nota nueva). La lectura y el editor son dos
// contenedores de scroll independientes (#cm-reader vs ED.view.scrollDOM), así
// que cambiar de modo no conserva el scroll por sí solo — hay que leerlo del
// contenedor que se oculta y aplicarlo al que aparece. Como en Live Preview los
// bloques no activos ya se pintan con el mismo render que el lector, ambos
// documentos tienen una altura total parecida y la fracción es una buena
// aproximación de "sigo en el mismo sitio".
function scrollFracOf(mode){
  const el = mode==='read' ? $('cm-reader') : (ED && ED.view.scrollDOM);
  if(!el) return 0;
  const max=el.scrollHeight-el.clientHeight;
  return max>0 ? el.scrollTop/max : 0;
}
function setScrollFrac(mode, frac){
  const el = mode==='read' ? $('cm-reader') : (ED && ED.view.scrollDOM);
  if(!el) return;
  const max=el.scrollHeight-el.clientHeight;
  el.scrollTop = max>0 ? frac*max : 0;
}
/* El editor se carga bajo demanda: en modo lectura no hace falta ED.set(). */
function ensureEditorContent(){
  if(!ED || !current) return;
  if(editorForPath===current.path) return;
  ED.set(current.content.replace(/\n+$/, '') + '\n\n\n\n\n');
  editorForPath=current.path;
  dirty=false; clearTimeout(saveTimer);
}
// Texto vivo del editor SOLO si corresponde a la nota abierta; si no, el
// contenido de `current` (que es la fuente de verdad en modo lectura).
function editorText(){
  return (ED && current && editorForPath===current.path)
    ? ED.getValue() : ((current&&current.content)||'');
}

/* Render del lector por trozos. `renderMarkdown()` de una nota entera hacía
   marked + DOMPurify de golpe en un solo tick (hasta 2 s con CPU ×6 en una
   nota de 60 KB): si rodías justo al abrirla, la rueda se quedaba esperando.
   Aquí se tokeniza una vez, se agrupan tokens en trozos de ~2 KB y se sanea/
   monta cada trozo en su propio frame. El HTML saneado se cachea por nota. */
const READER_CHUNK_CACHE = new Map();
const READER_CACHE_MAX = 12;
const READER_BUDGET_MS = 6;
let readerRenderSeq = 0;
let readerCleanup = null;
function readerHash(s){
  let h=2166136261;
  for(let i=0;i<s.length;i++){ h^=s.charCodeAt(i); h=Math.imul(h,16777619); }
  return (h>>>0).toString(36);
}
function readerChunks(md){
  const key=readerHash(md)+':'+md.length;
  if(READER_CHUNK_CACHE.has(key)){
    const hit=READER_CHUNK_CACHE.get(key);
    READER_CHUNK_CACHE.delete(key); READER_CHUNK_CACHE.set(key,hit);
    return hit;
  }
  let entry;
  try{
    const {body,props}=parseFrontmatter(md);
    const tokens=marked.lexer(extractFootnotes(body));
    const links=tokens.links||{};
    let prefix='';
    if(props){ prefix='<div class="note-props"><table>';
      props.forEach(([k,v])=>{prefix+=`<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;});
      prefix+='</table></div>'; }
    const raw=[]; let group=[], size=0;
    const flush=()=>{
      if(!group.length) return;
      const arr=group.slice(); arr.links=links;
      raw.push(marked.parser(arr)); group=[]; size=0;
    };
    tokens.forEach(t=>{
      if(group.length && size+t.raw.length>2000) flush();
      group.push(t); size+=t.raw.length;
      if(t.raw.length>=2000) flush();
    });
    flush();
    if(prefix){ if(raw.length) raw[0]=prefix+raw[0]; else raw.unshift(prefix); }
    // `safe` se rellena perezosamente: DOMPurify corre en el frame en que se
    // monta cada trozo, no de golpe antes del primer pintado.
    entry={raw, safe:new Array(raw.length)};
  }catch(_){ entry={raw:[renderMarkdown(md)], safe:[null]}; }
  READER_CHUNK_CACHE.set(key,entry);
  if(READER_CHUNK_CACHE.size>READER_CACHE_MAX) READER_CHUNK_CACHE.delete(READER_CHUNK_CACHE.keys().next().value);
  return entry;
}
function renderReader(scrollFrac){
  const rd=$('cm-reader'); if(!rd) return;
  if(readerCleanup) readerCleanup();
  const seq=++readerRenderSeq;
  const md=(current&&current.content)||'';
  const entry=readerChunks(md), chunks=entry.raw;
  let i=0, userScrolled=false;
  const onUserScroll=()=>{ userScrolled=true; };
  const cleanup=()=>{
    rd.removeEventListener('wheel', onUserScroll);
    rd.removeEventListener('touchstart', onUserScroll);
    rd.removeEventListener('keydown', onUserScroll);
    if(readerCleanup===cleanup) readerCleanup=null;
  };
  readerCleanup=cleanup;
  rd.addEventListener('wheel', onUserScroll, {passive:true});
  rd.addEventListener('touchstart', onUserScroll, {passive:true});
  rd.addEventListener('keydown', onUserScroll);
  rd.innerHTML=''; rd.dataset.renderState='loading';
  const applyFrac=()=>{
    if(!userScrolled && scrollFrac){
      const max=Math.max(0, rd.scrollHeight-rd.clientHeight);
      rd.scrollTop=scrollFrac*max;
    }
  };
  const step=()=>{
    if(seq!==readerRenderSeq || !rd.isConnected){ cleanup(); return; }
    const start=performance.now();
    while(i<chunks.length && performance.now()-start<READER_BUDGET_MS){
      const idx=i++;
      let html=entry.safe[idx];
      if(!html){ html=DOMPurify.sanitize(chunks[idx], SANITIZE_CONFIG); entry.safe[idx]=html; }
      const tpl=document.createElement('template');
      tpl.innerHTML=html;
      // Montamos el trozo YA pegado al lector: postProcess necesita que los
      // nodos estén en el documento para Mermaid y las imágenes midan bien.
      const box=document.createElement('div');
      while(tpl.content.firstChild) box.appendChild(tpl.content.firstChild);
      rd.appendChild(box);
      try{ postProcess(box,0,{deferHighlight:true}); }catch(_){}
      while(box.firstChild) rd.insertBefore(box.firstChild, box);
      box.remove();
    }
    applyFrac();
    if(i<chunks.length) requestAnimationFrame(step);
    else{
      cleanup(); rd.dataset.renderState='done';
      if(NF.open && viewMode==='read') nfMarkReader(false);   // la lupa sobrevive al cambio de nota/modo
      applyFrac();
    }
  };
  requestAnimationFrame(step);
}
function applyViewMode(scrollFrac){
  const btn=$('btn-view-toggle'), host=$('cm-host'), rd=$('cm-reader');
  const reading = viewMode==='read';
  if(btn){ btn.classList.toggle('reading', reading);
    btn.title = reading ? 'Editar nota' : 'Modo lectura';
    btn.setAttribute('aria-label', reading ? 'Editar nota' : 'Ver en modo lectura'); }
  if(host) host.style.display = reading ? 'none' : 'flex';
  if(rd) rd.style.display = reading ? 'block' : 'none';
  if(reading) renderReader(scrollFrac);
  else if(ED){
    ensureEditorContent();
    if(scrollFrac) setScrollFrac('edit', scrollFrac);
    try { ED.view.focus(); } catch(_){}
  }
  // Al volver a edición el lector ya no pinta: recalcular con el documento de CM.
  if(NF.open && !reading) nfApply(false);
}
function toggleViewMode(){
  if(!CAN_WRITE) return;   // sin escritura no hay modo edición
  const frac = scrollFracOf(viewMode);
  // Al salir de edición, sincroniza el contenido más reciente del editor antes de renderizar.
  if(viewMode==='edit' && ED && current && editorForPath===current.path)
    current.content = ED.getValue().replace(/\n+$/, '');
  viewMode = viewMode==='read' ? 'edit' : 'read';
  localStorage.setItem('cogny-view-mode', viewMode);
  applyViewMode(frac);
}

/* ════════════ Buscar DENTRO de la nota (lupa del toolbar) ════════════ */
/* Nada que ver con el buscador del sidebar: aquí sólo se busca en la nota
   abierta. En lectura se marcan los <mark> del DOM renderizado; en edición se
   usan decoraciones de CodeMirror (por eso balucm.js exporta StateField,
   Decoration y RangeSetBuilder y acepta extensiones al crear el editor). */
const NF = {
  open:false, q:'', caseSensitive:false, wholeWord:false, capped:false,
  index:0, matches:[], readerMarks:[], path:null,
  version:0, appliedVersion:0, timer:null, field:null, returnFocus:null,
  btn:null, panel:null, input:null, caseBtn:null, wordBtn:null, count:null, prev:null, next:null
};
function nfEls(){
  if(NF.btn) return true;
  NF.btn=$('btn-note-find'); NF.panel=$('note-find-panel'); NF.input=$('note-find-input');
  NF.caseBtn=$('note-find-case'); NF.wordBtn=$('note-find-word');
  NF.count=$('note-find-count'); NF.prev=$('note-find-prev'); NF.next=$('note-find-next');
  return !!(NF.btn && NF.panel && NF.input);
}
function nfFindMatches(text, q, sensitive){
  const out=[];
  if(!q || !text) return out;
  // Regex con /u + /i: la comparación insensible a mayúsculas hace plegado
  // Unicode SIN alterar la longitud del texto (toLowerCase() puede convertir
  // "İ" en dos code units y desplazar todos los offsets). Escapamos la query
  // porque es texto del usuario, no un patrón.
  const escaped=q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  // `\\b` de JS es ASCII-only: con acentos no reconocería el final de una
  // palabra. Los lookarounds con propiedades Unicode sí, y son de ancho cero
  // (no desplazan los offsets que luego usan CM y el DOM).
  const left=NF.wholeWord?'(?<![\\p{L}\\p{N}_])':'';
  const right=NF.wholeWord?'(?![\\p{L}\\p{N}_])':'';
  let re;
  try{ re=new RegExp(left+escaped+right, sensitive?'gu':'giu'); }
  catch(_){
    try{ re=new RegExp((NF.wholeWord?'\\b':'')+escaped+(NF.wholeWord?'\\b':''), sensitive?'g':'gi'); }
    catch(__){ return out; }
  }
  let m, guard=0;
  // Tope generoso: evita congelar la pestaña si alguien busca "a" en una nota enorme.
  while((m=re.exec(text))!==null && guard++<20000){
    if(m[0].length===0){ re.lastIndex++; continue; }
    out.push({from:m.index, to:m.index+m[0].length});
  }
  NF.capped=guard>=20000;
  return out;
}
function nfDecorations(doc){
  const CM=window.BaluCM;
  const set=new CM.RangeSetBuilder();
  // Ésta es la única fuente de coincidencias en modo edición: el StateField se
  // recalcula en cada transacción que enviamos y deja NF.matches listo para el
  // contador y para navegar, sin volver a escanear el documento.
  NF.matches=nfFindMatches(doc.toString(), NF.q, NF.caseSensitive);
  NF.matches.forEach((m,i)=>set.add(m.from,m.to,CM.Decoration.mark({
    class:'note-find-hit'+(i===NF.index?' is-active':'')
  })));
  return set.finish();
}
function nfField(){
  if(NF.field || !window.BaluCM || !window.BaluCM.StateField) return NF.field;
  NF.field=window.BaluCM.StateField.define({
    create:state=>nfDecorations(state.doc),
    update:(value,tr)=>{
      if(tr.docChanged || NF.appliedVersion!==NF.version){
        NF.appliedVersion=NF.version;
        return nfDecorations(tr.state.doc);
      }
      return value;
    },
    provide:f=>window.BaluCM.EditorView.decorations.from(f)
  });
  return NF.field;
}
function nfUpdateUI(){
  if(!nfEls()) return;
  const n=NF.matches.length;
  NF.count.textContent=(NF.q ? (n?NF.index+1:0) : 0)+'/'+n+(NF.capped&&n>=20000?'+':'');
  NF.prev.disabled=NF.next.disabled=!n;
  NF.input.setAttribute('aria-invalid', NF.q && !n ? 'true':'false');
}
function nfClearReaderMarks(){
  NF.readerMarks=[];
  const rd=$('cm-reader'); if(!rd) return;
  rd.querySelectorAll('mark.note-find-hit').forEach(m=>m.replaceWith(document.createTextNode(m.textContent)));
  rd.normalize();
}
/* Marca las coincidencias sobre el HTML ya renderizado. Aplanamos los nodos de
   texto para que una búsqueda que cruza etiquetas (p.ej. "foo **bar**") también
   encuentre; luego sustituimos los trozos de derecha a izquierda para no
   desplazar los offsets de los que quedan por marcar. */
function nfMarkReader(scroll){
  const rd=$('cm-reader'); if(!rd) return;
  nfClearReaderMarks();
  const nodes=[], offsets=[]; let full='';
  if(NF.q){
    const walker=document.createTreeWalker(rd, NodeFilter.SHOW_TEXT, {acceptNode(node){
      if(!node.nodeValue) return NodeFilter.FILTER_REJECT;
      const p=node.parentElement;
      if(!p || p.closest('script,style,svg,math,.katex,.mermaid,.code-copy,[hidden],details:not([open]),.is-hidden')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }});
    let node;
    // Un separador entre bloques evita coincidencias falsas que crucen dos
    // párrafos/elementos (p.ej. "foo" + "bar" => "foobar").
    while((node=walker.nextNode())){ if(full) full+='\n'; offsets.push(full.length); nodes.push(node); full+=node.nodeValue; }
  }
  NF.matches=nfFindMatches(full, NF.q, NF.caseSensitive);
  if(NF.index>=NF.matches.length) NF.index=0;
  const nodeAt=pos=>{
    let lo=0, hi=offsets.length-1;
    while(lo<hi){ const mid=(lo+hi+1)>>1; if(offsets[mid]<=pos) lo=mid; else hi=mid-1; }
    return lo;
  };
  // Un mismo nodo de texto puede tener varias coincidencias: hay que reconstruir
  // ese nodo de una sola vez. Hacer un replaceChild por coincidencia deja el
  // nodo ya descolgado y el segundo replaceChild revienta.
  const byNode=new Map();
  NF.matches.forEach((m,i)=>{
    const first=nodeAt(m.from), last=nodeAt(Math.max(m.from,m.to-1));
    for(let k=first;k<=last;k++){
      const base=offsets[k], len=nodes[k].nodeValue.length;
      const a=Math.max(m.from,base)-base, b=Math.min(m.to,base+len)-base;
      if(b<=a) continue;
      if(!byNode.has(k)) byNode.set(k,[]);
      // idx conserva la coincidencia origen: una coincidencia que cruza varios
      // nodos se parte en varios <mark>, pero para navegar queremos el primero.
      byNode.get(k).push({a,b,idx:i,active:i===NF.index});
    }
  });
  [...byNode.entries()].map(([k,ranges])=>({k,ranges})).sort((x,y)=>y.k-x.k).forEach(g=>{
    const node=nodes[g.k], val=node.nodeValue, frag=document.createDocumentFragment();
    g.ranges.sort((a,b)=>a.a-b.a);
    let pos=0;
    g.ranges.forEach(r=>{
      if(r.a<pos) return;
      if(r.a>pos) frag.appendChild(document.createTextNode(val.slice(pos,r.a)));
      const mark=document.createElement('mark');
      mark.className='note-find-hit'+(r.active?' is-active':'');
      mark.textContent=val.slice(r.a,r.b);
      frag.appendChild(mark);
      if(!NF.readerMarks[r.idx]) NF.readerMarks[r.idx]=mark;
      pos=r.b;
    });
    if(pos<val.length) frag.appendChild(document.createTextNode(val.slice(pos)));
    if(node.parentNode) node.parentNode.replaceChild(frag,node);
  });
  nfUpdateUI();
  if(scroll && NF.matches.length){
    const active=NF.readerMarks[NF.index] || rd.querySelector('mark.note-find-hit.is-active');
    if(active) active.scrollIntoView({block:'center', behavior:'smooth'});
  }
}
function nfApply(scroll){
  if(!NF.open || !current) return;
  if(NF.path!==current.path){ NF.path=current.path; NF.index=0; }
  if(viewMode==='edit'){
    // Un único dispatch: el StateField recalcula las decoraciones y actualiza
    // NF.matches con el documento vivo (ED.getValue(), no current.content).
    NF.version++;
    if(ED) try{ ED.view.dispatch({}); }catch(_){}
    if(!ED || !NF.field) NF.matches=nfFindMatches(ED?ED.getValue():'', NF.q, NF.caseSensitive);
    if(NF.index>=NF.matches.length) NF.index=0;
    nfUpdateUI();
    if(scroll && NF.matches.length) nfGoTo(NF.index);
  } else {
    nfMarkReader(scroll);
  }
}
function nfGoTo(i){
  if(!NF.matches.length) return;
  NF.index=(i+NF.matches.length)%NF.matches.length;
  const m=NF.matches[NF.index];
  if(viewMode==='edit' && ED){
    NF.version++;   // reconstruye las decoraciones con la coincidencia activa
    try{ ED.view.dispatch({selection:{anchor:m.from,head:m.to},scrollIntoView:true}); }catch(_){}
    nfUpdateUI();
  } else {
    const rd=$('cm-reader');
    if(rd){
      rd.querySelectorAll('mark.note-find-hit.is-active').forEach(el=>el.classList.remove('is-active'));
      // readerMarks tiene una entrada por coincidencia (no por <mark>), así que
      // funciona aunque una coincidencia esté partida entre varios nodos.
      const mark=NF.readerMarks[NF.index] || rd.querySelectorAll('mark.note-find-hit')[NF.index];
      if(mark) mark.classList.add('is-active');
      nfUpdateUI();
      if(mark) mark.scrollIntoView({block:'center',behavior:'smooth'});
    }
  }
}
function nfStep(dir){
  // Si el usuario da Enter justo después de escribir, aplica primero el texto
  // pendiente para no navegar con una lista de coincidencias antigua.
  if(NF.timer){ clearTimeout(NF.timer); NF.timer=null; nfApply(false); }
  if(NF.matches.length) nfGoTo(NF.index+dir);
}
function nfRefresh(opts){
  opts=opts||{};
  if(!NF.open) return;
  clearTimeout(NF.timer);
  if(opts.debounce){ NF.timer=setTimeout(()=>nfApply(false),120); return; }
  nfApply(opts.scroll!==false);
}
function toggleNoteFind(force){
  if(!nfEls()) return;
  const show=(force===undefined)?!NF.open:force;
  if(show){
    if(!current || $('vault-toolbar').style.display==='none') return;
    if(!NF.open) NF.returnFocus=document.activeElement;   // para devolver el foco al cerrar
    NF.open=true;
    NF.panel.hidden=false;
    NF.btn.classList.add('on');
    NF.btn.setAttribute('aria-pressed','true');
    NF.btn.setAttribute('aria-expanded','true');
    $('format-bar').classList.remove('open');   // evita que dos paneles se solapen
    NF.input.focus(); NF.input.select();
    nfApply(false);
  } else {
    closeNoteFind();
  }
}
function closeNoteFind(){
  if(!NF.open) return;
  NF.open=false; NF.q=''; NF.index=0; NF.matches=[];
  clearTimeout(NF.timer);
  if(nfEls()){
    NF.panel.hidden=true; NF.input.value='';
    NF.btn.classList.remove('on');
    NF.btn.setAttribute('aria-pressed','false');
    NF.btn.setAttribute('aria-expanded','false');
    nfUpdateUI();
  }
  nfClearReaderMarks();
  if(ED){ NF.version++; try{ ED.view.dispatch({}); }catch(_){} }
  const back=NF.returnFocus; NF.returnFocus=null;
  if(back && back.isConnected && typeof back.focus==='function' && back!==NF.input){
    try{ back.focus(); }catch(_){}
  }
}

/* ════════════ Editor Live Preview (CodeMirror) ════════════ */
function initEditor(){
  if(ED || !window.BaluCM){ return; }
  ED = BaluCM.create($('cm-host'), { doc:'', renderBlock:renderBlockLP, onChange:()=>onEdit(),
    extensions:[nfField()] });   // decoraciones de la lupa dentro del editor
  window.ED = ED;
  const dom = ED.dom;
  // Atrapa Tab/Shift+Tab dentro del editor para que el foco no salte a los
  // botones/sidebar de la página (comportamiento por defecto de CM6 por accesibilidad).
  dom.addEventListener('keydown', e=>{
    if(e.key!=='Tab') return;
    e.preventDefault(); e.stopPropagation();
    const view=ED.view; if(!view) return;
    const st=view.state;
    if(e.shiftKey){
      const changes=[]; const seen=new Set();
      for(const r of st.selection.ranges){
        const l1=st.doc.lineAt(r.from).number, l2=st.doc.lineAt(r.to).number;
        for(let n=l1;n<=l2;n++){ if(seen.has(n)) continue; seen.add(n);
          const ln=st.doc.line(n);
          const m=ln.text.match(/^(\t| {1,4})/);
          if(m) changes.push({from:ln.from, to:ln.from+m[0].length});
        }
      }
      if(changes.length) view.dispatch({changes});
    } else {
      view.dispatch(st.replaceSelection('\t'));
    }
  });
  // ── Flechas ↑/↓ línea a línea (también a través de bloques renderizados) ──
  // En Live Preview, todo bloque que no tiene el cursor (párrafo, lista, tabla,
  // cita, código…) es UN widget que ocupa varias líneas del documento. El
  // movimiento vertical nativo de CM6 salta por encima de esos widgets: desde
  // la línea de debajo de un párrafo, ↑ lleva el cursor al principio del
  // bloque (o más allá), sin pasar por sus renglones. Aquí tomamos el control
  // sólo cuando la flecha va a CAMBIAR de línea del documento (dentro de una
  // línea que se parte en varios renglones, sigue mandando CM6):
  //   1. Buscamos la línea vecina; si es una imagen (siempre renderizada) la
  //      saltamos. Si es un bloque renderizado, su rango entero es el destino.
  //   2. Colocamos el cursor en el borde cercano (↑ final, ↓ inicio): eso
  //      "revela" el bloque como texto fuente.
  //   3. Con el texto ya maquetado, afinamos al último (↑) o primer (↓)
  //      renglón visual conservando la columna horizontal de partida.
  // Resultado: el cursor recorre el texto renglón a renglón como en Word u Obsidian.
  let _navX=null, _navHead=-1;
  dom.addEventListener('keydown', e=>{
    if((e.key!=='ArrowUp' && e.key!=='ArrowDown') || e.isComposing) return;
    if(e.shiftKey||e.ctrlKey||e.altKey||e.metaKey) return;
    const v=ED.view; if(!v) return;
    if(dom.querySelector('.cm-tooltip-autocomplete')) return;   // la lista de sugerencias usa las flechas
    const st=v.state, sel=st.selection.main; if(!sel.empty) return;
    const forward=e.key==='ArrowDown';
    const line=st.doc.lineAt(sel.head);
    try{
      const t=v.moveVertically(sel, forward).head;
      if(t>=line.from && t<=line.to) return;                    // se queda en la misma línea (renglón partido)
    }catch(_){ return; }
    // Línea vecina, saltando imágenes (no se puede entrar en ellas).
    let n=line.number, from, to;
    for(;;){
      n+=forward?1:-1;
      if(n<1 || n>st.doc.lines) return;                         // primera/última línea: nada que hacer
      const adj=st.doc.line(n), blk=v.lineBlockAt(adj.from), w=blk.widget;
      if(w && w.isImage){ n=st.doc.lineAt(forward?blk.to:blk.from).number; continue; }
      if(w && typeof w.src==='string'){ from=blk.from; to=blk.to; }
      else { from=adj.from; to=adj.to; }
      break;
    }
    e.preventDefault(); e.stopPropagation();
    const c0=v.coordsAtPos(sel.head);
    const x=(sel.head===_navHead && _navX!=null) ? _navX : (c0 ? c0.left : null);
    const edge=forward ? from : to;
    v.dispatch({selection:{anchor:edge}, scrollIntoView:true});
    _navHead=edge; _navX=x;
    if(x==null) return;
    // El bloque acaba de pasar de widget a texto fuente: esperamos a que se maquete.
    v.requestMeasure({
      read:()=>{
        const c=v.coordsAtPos(edge, forward ? 1 : -1);
        return c ? v.posAtCoords({x, y:(c.top+c.bottom)/2}) : null;
      },
      write:pos=>{
        if(pos==null || v.state.selection.main.head!==edge) return;
        pos=Math.max(from, Math.min(to, pos));
        if(pos!==edge){ v.dispatch({selection:{anchor:pos}}); _navHead=pos; }
      },
    });
  }, true);
  // ── Auto-cierre de bloques de código ───────────────────────────────
  // El keymap de Markdown no cierra los cercados: al teclear la 3ª comilla
  // de un ``` al principio de una línea, CM6 inserta la comilla y ahí se
  // queda, obligando a teclear el cierre a mano. Lo interceptamos en
  // `beforeinput` (fase de captura, antes que el manejador de CM6) y
  // completamos el bloque dejando el cursor en el hueco del medio:
  //
  //     ```
  //     <cursor>
  //     ```
  //
  ED.view.dom.addEventListener('beforeinput', e=>{
    if(e.inputType!=='insertText' || e.data!=='`') return;
    const v=ED.view; if(!v) return;
    const st=v.state, sel=st.selection.main;
    if(!sel.empty) return;                                      // con selección, no tocar
    const pos=sel.head, line=st.doc.lineAt(pos);
    if(line.to!==pos) return;                                   // sólo al final de la línea
    const m=/^([ \t]*)``$/.exec(st.doc.sliceString(line.from, pos));
    if(!m) return;                                              // ésta es la 3ª comilla
    e.preventDefault(); e.stopPropagation();
    const indent=m[1];
    v.dispatch({
      changes:{from:line.from, to:pos, insert:indent+'```\n\n'+indent+'```'},
      selection:{anchor:line.from+indent.length+4},             // hueco entre las vallas
      userEvent:'input',
    });
  }, true);
  // Aislar el editor del teclado: cualquier pérdida de foco que NO venga de un clic/touch
  // reciente (ni de un input/textarea legítimo como la búsqueda o un modal) vuelve a
  // poner el foco en el editor. Solo el ratón puede sacarte del editor.
  dom.addEventListener('focusout', ()=>{
    setTimeout(()=>{
      if(!current) return;                                                            // sin nota abierta
      const a=document.activeElement;
      if(!a || dom.contains(a)) return;                                               // sigue en el editor
      if(performance.now() - lastPointerAt < 350) return;                             // clic/toque reciente: respetar
      if(a.isContentEditable || ['INPUT','TEXTAREA','SELECT'].includes(a.tagName)) return;
      if(a.closest('.modal-back')||a.closest('#ctx-menu')||a.closest('#input-dialog')||a.closest('#confirm-dialog')) return;
      try { ED.view.focus(); } catch(_){}
    }, 0);
  });
  // Navegación de wikilinks / tags / embeds dentro de los bloques renderizados.
  dom.addEventListener('click', async e=>{
    const im=e.target.closest('img');
    if(im && im.closest('.cm-lp-block')){ e.preventDefault(); e.stopPropagation(); openLightbox(im.src); return; }
    const wl=e.target.closest('.wikilink');
    if(wl){ const name=(wl.dataset.target||'').split('#')[0].split('|')[0].trim();
      const f=findFileByName(name);
      if(f) openNote(f.path);
      else showConfirmDialog('Crear nota',`La nota «${name}» no existe. ¿Crearla?`,'Crear',async()=>{
        const res=await api('/api/notes/create',{parent: current?current.path.split('/').slice(0,-1).join('/'):'', name, type:'note'});
        if(res.error){alert(res.error);return;} revealPath(res.path); await loadTree(); openNote(res.path);});
      return; }
    const tg=e.target.closest('.tag-pill');
    if(tg){ toggleSearch(true); $('vault-search-input').value='#'+tg.dataset.tag; syncSearchClear(); renderTree(); return; }
    const op=e.target.closest('.embed-title[data-open]');
    if(op){ openNote(op.dataset.open); }
  });
  // Doble clic en imagen de bloque LP → lightbox
  dom.addEventListener('dblclick', e=>{
    const im=e.target.closest('img');
    if(im && im.closest('.cm-lp-block')){ openLightbox(im.src); }
  });
  // FIX cursor: al clicar un bloque renderizado (live-preview) CM6 coloca mal el
  // cursor (lo lleva al inicio de la linea, o a la linea equivocada si hay lineas
  // en blanco). posAtCoords() SI devuelve la posicion exacta, asi que tras el clic
  // corregimos la seleccion a esa posicion. Solo para clics simples (sin arrastre)
  // y fuera de elementos interactivos (enlaces, imagenes, checkboxes, codigo).
  let _lpDownX=0,_lpDownY=0,_lpDownPos=null;
  dom.addEventListener('mousedown', e=>{
    _lpDownPos=null;
    if(e.button!==0) return;
    const blk=e.target.closest('.cm-lp-block'); if(!blk) return;
    if(e.target.closest('a,button,input,textarea,img,.wikilink,.tag-pill,.embed-title,.internal-embed,.code-copy,.cm-code-line,.task-list-item-checkbox,input[type=checkbox]')) return;
    const v=ED.view; if(!v) return;
    const pos=v.posAtCoords({x:e.clientX,y:e.clientY});
    if(pos==null) return;
    _lpDownX=e.clientX; _lpDownY=e.clientY; _lpDownPos=pos;
  }, true);
  dom.addEventListener('mouseup', e=>{
    if(_lpDownPos==null) return;
    const pos=_lpDownPos; _lpDownPos=null;
    // si hubo arrastre (seleccion), no tocar
    if(Math.abs(e.clientX-_lpDownX)>3 || Math.abs(e.clientY-_lpDownY)>3) return;
    const v=ED.view; if(!v) return;
    requestAnimationFrame(()=>{ try{
      const cur=v.state.selection.main;
      if(cur.empty && cur.head!==pos){ v.dispatch({selection:{anchor:pos}}); v.focus(); }
      // 2a pasada: revelada ya la fuente de la linea, posAtCoords es preciso por
      // caracter; afinamos a donde se hizo clic (solo si cae en la MISMA linea).
      requestAnimationFrame(()=>{ try{
        const pos2=v.posAtCoords({x:_lpDownX,y:_lpDownY});
        if(pos2==null) return;
        const l1=v.state.doc.lineAt(pos).number, l2=v.state.doc.lineAt(pos2).number;
        const c=v.state.selection.main;
        if(l1===l2 && c.empty && c.head!==pos2){ v.dispatch({selection:{anchor:pos2}}); }
      }catch(_){}});
    }catch(_){}});
  }, true);
  // Image LP blocks: clicking them places cursor near the image.
  // The 5 blank lines appended in openNote ensure there are always real text
  // lines BELOW the image that the user can click to continue writing.
  // Clic derecho sobre imagen → menú "Borrar imagen".
  dom.addEventListener('contextmenu', e=>{
    const img=e.target.closest('img'); if(!img) return;
    const info=imageInfoFromEl(img); if(!info) return;
    e.preventDefault(); showImageCtxMenu(e, info);
  });
  // Pegar imágenes del portapapeles.
  dom.addEventListener('paste', e=>{
    const items=(e.clipboardData&&e.clipboardData.items)||[];
    for(const it of items){ if(it.kind==='file'&&it.type.startsWith('image/')){ e.preventDefault(); const f=it.getAsFile(); if(f) handleImageFile(f); return; } }
    // Fallback: algún navegador no lista el archivo en `items` pero sí en `files`
    // (p.ej. ciertas combinaciones de herramienta de captura + navegador en Linux).
    const files=(e.clipboardData&&e.clipboardData.files)||[];
    for(const f of files){ if(f&&f.type&&f.type.startsWith('image/')){ e.preventDefault(); handleImageFile(f); return; } }
  });
  // Arrastrar y soltar imágenes.
  ['dragover','dragenter'].forEach(ev=>dom.addEventListener(ev, e=>{
    if(e.dataTransfer&&[...e.dataTransfer.types||[]].includes('Files')){ e.preventDefault(); dom.classList.add('drag'); }}));
  ['dragleave','dragend'].forEach(ev=>dom.addEventListener(ev, ()=>dom.classList.remove('drag')));
  dom.addEventListener('drop', e=>{ if(!e.dataTransfer||!e.dataTransfer.files.length) return;
    e.preventDefault(); dom.classList.remove('drag'); handleImageFiles([...e.dataTransfer.files]); });
}

/* ════════════ Paneles redimensionables (escritorio): lista / editor / vista ════════════ */
(function setupResizers(){
  const PX=e=>e.touches?e.touches[0].clientX:e.clientX;
  // Crea el comportamiento de arrastre de un divisor.
  function makeDrag(rz, onMove, onEnd){
    if(!rz) return;
    function down(e){ if(window.innerWidth<768) return; e.preventDefault();
      const x0=PX(e); const ctx=onMove.start();
      rz.classList.add('dragging'); document.body.style.cursor='col-resize'; document.body.style.userSelect='none';
      function move(ev){ onMove.run(ctx, PX(ev)-x0); if(ev.cancelable) ev.preventDefault(); }
      function up(){ rz.classList.remove('dragging'); document.body.style.cursor=''; document.body.style.userSelect='';
        onEnd&&onEnd(ctx);
        window.removeEventListener('mousemove',move); window.removeEventListener('mouseup',up);
        window.removeEventListener('touchmove',move); window.removeEventListener('touchend',up); }
      window.addEventListener('mousemove',move); window.addEventListener('mouseup',up);
      window.addEventListener('touchmove',move,{passive:false}); window.addEventListener('touchend',up);
    }
    rz.addEventListener('mousedown',down); rz.addEventListener('touchstart',down,{passive:false});
  }
  // 1) Ancho de la columna del árbol
  const side=$('vault-side'), KEY_S='vault-side-w';
  const sw=parseInt(localStorage.getItem(KEY_S)||'',10);
  if(sw>=180 && window.innerWidth>=768) side.style.width=sw+'px';
  makeDrag($('rz-side'),
    {start:()=>({w:side.offsetWidth}), run:(c,dx)=>{ side.style.width=Math.max(180,Math.min(560,c.w+dx))+'px'; }},
    ()=>localStorage.setItem(KEY_S, side.offsetWidth));
})();

/* ════════════ Diálogos inline (prompt/confirm accesibles) ════════════ */
function showInputDialog(title, defaultVal, onOk, opts){
  opts=opts||{};
  const dlg=$('input-dialog'),field=$('id-field'),desc=$('id-desc');
  $('id-title').textContent=title;
  if(opts.desc){desc.textContent=opts.desc;desc.style.display='';}else desc.style.display='none';
  field.value=defaultVal||''; field.placeholder=opts.placeholder||'';
  $('id-ok').textContent=opts.okLabel||'Aceptar';
  dlg.style.display=''; dlg.classList.add('show');
  const prev=document.activeElement;
  setTimeout(()=>{field.focus();if(defaultVal)field.select();},60);
  function close(ok){
    dlg.classList.remove('show'); dlg.style.display='none';
    okBtn.removeEventListener('click',okH); cancelBtn.removeEventListener('click',cancelH);
    field.removeEventListener('keydown',keyH);
    if(ok && field.value.trim()) onOk(field.value.trim());
    if(prev&&prev.focus) try{prev.focus();}catch(_){}
  }
  function keyH(e){if(e.key==='Enter'){e.preventDefault();close(true);}if(e.key==='Escape'){e.preventDefault();close(false);}}
  const okBtn=$('id-ok'),cancelBtn=$('id-cancel');
  const okH=()=>close(true),cancelH=()=>close(false);
  okBtn.addEventListener('click',okH); cancelBtn.addEventListener('click',cancelH);
  field.addEventListener('keydown',keyH);
}
function showConfirmDialog(title, msg, okLabel, onOk, onCancel){
  const dlg=$('confirm-dialog');
  $('cd-title').textContent=title; $('cd-msg').textContent=msg;
  $('cd-ok').textContent=okLabel||'Confirmar';
  dlg.style.display=''; dlg.classList.add('show');
  const prev=document.activeElement;
  setTimeout(()=>$('cd-cancel').focus(),60);
  function close(ok){
    dlg.classList.remove('show'); dlg.style.display='none';
    okBtn.removeEventListener('click',okH); cancelBtn.removeEventListener('click',cancelH);
    dlg.removeEventListener('keydown',keyH);
    if(ok) onOk(); else if(onCancel) onCancel();
    if(prev&&prev.focus) try{prev.focus();}catch(_){}
  }
  function keyH(e){if(e.key==='Escape'){e.preventDefault();close(false);}}
  const okBtn=$('cd-ok'),cancelBtn=$('cd-cancel');
  const okH=()=>close(true),cancelH=()=>close(false);
  okBtn.addEventListener('click',okH); cancelBtn.addEventListener('click',cancelH);
  dlg.addEventListener('keydown',keyH);
}

function confirmAsync(title, msg, okLabel){
  return new Promise(resolve=>showConfirmDialog(title, msg, okLabel, ()=>resolve(true), ()=>resolve(false)));
}
/* ════════════ Create / rename / delete ════════════ */
function currentFolderContext(){
  const active=document.querySelector('.tree-row.active');
  if(active){ if(active.dataset.type==='folder') return active.dataset.path;
    const p=active.dataset.path.split('/'); p.pop(); return p.join('/'); }
  return '';
}
// Abre todas las carpetas ancestro de una ruta para que el elemento sea visible.
function revealPath(path){ const parts=path.split('/'); let acc='';
  for(let i=0;i<parts.length-1;i++){ acc=acc?acc+'/'+parts[i]:parts[i]; expanded.add(acc); } persistExpanded(); }
async function newNote(parent){
  if(!guardWrite()) return;
  showInputDialog('Nueva nota','',async name=>{
    const res=await api('/api/notes/create',{parent: parent ?? currentFolderContext(), name, type:'note'});
    if(res.error){alert(res.error);return;} revealPath(res.path); await loadTree(); openNote(res.path);
  },{placeholder:'Nombre de la nota',okLabel:'Crear'});
}
async function newFolder(parent){
  if(!guardWrite()) return;
  showInputDialog('Nueva carpeta','',async name=>{
    const res=await api('/api/notes/create',{parent: parent ?? currentFolderContext(), name, type:'folder'});
    if(res.error){alert(res.error);return;} revealPath(res.path); expanded.add(res.path); persistExpanded(); await loadTree();
  },{placeholder:'Nombre de la carpeta',okLabel:'Crear'});
}
async function renameItem(it){
  if(!guardWrite()) return;
  showInputDialog('Renombrar',it.name,async name=>{
    if(name===it.name) return;
    const res=await api('/api/notes/rename',{path:it.path, name}); if(res.error){alert(res.error);return;}
    const wasOpen=current&&current.path===it.path;
    const remap = p => (p===it.path || p.startsWith(it.path+'/')) ? res.path + p.slice(it.path.length) : p;
    tabs.forEach(t=>{ t.path = remap(t.path); t.history = t.history.map(remap); });
    await loadTree(); renderTabs();
    if(wasOpen) openNote(res.path);
  },{okLabel:'Renombrar'});
}
/* "Hacer privada"/"Hacer pública": la nota —o la carpeta entera, y con ella
   todo lo que cuelgue— deja de (o vuelve a) verse desde `/conocimiento`.
   Dentro de Cogny con sesión no cambia nada más que el color gris del árbol
   (ver `.tree-row.is-private` en notes.css). */
async function togglePrivate(it, makePrivate){
  const res=await api('/api/notes/set-private', {path:it.path, private:makePrivate});
  if(res.error){ alert(res.error); return; }
  await loadTree();
}

async function deleteItem(it){
  if(!guardWrite()) return;
  const what=it.type==='folder'?'la carpeta y todo su contenido':(it.type==='note'?'la nota':'el archivo');
  showConfirmDialog('Borrar',`¿Borrar ${what} «${it.name}»?`,'Sí, borrar',async ()=>{
    const res=await api('/api/notes/delete',{path:it.path}); if(res.error){alert(res.error);return;}
    const isHit = p => p===it.path || p.startsWith(it.path+'/');
    for(let i=tabs.length-1;i>=0;i--){
      const t = tabs[i];
      for(let j=t.history.length-1;j>=0;j--) if(isHit(t.history[j])){ t.history.splice(j,1); if(j<=t.idx) t.idx--; }
      if(isHit(t.path)){
        tabs.splice(i,1);
        if(i < activeTabIdx) activeTabIdx--;
        else if(i === activeTabIdx) activeTabIdx = -1;
      }
    }
    if(current&&isHit(current.path)){
      current=null; dirty=false; $('vault-toolbar').style.display='none'; $('vault-body').style.display='none'; $('vault-empty').style.display='flex'; }
    if(tabs.length>0 && (activeTabIdx<0 || activeTabIdx>=tabs.length)){
      activeTabIdx = 0; openNote(tabs[0].path);
    }
    renderTabs(); updateNavButtons();
    loadTree();
  });
}

/* ════════════ Context menu ════════════ */
const iconLockClosed='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 17a2 2 0 0 0 2-2 2 2 0 0 0-2-2 2 2 0 0 0-2 2 2 2 0 0 0 2 2zm6-9h-1V6a5 5 0 0 0-10 0v2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zM8.9 6a3.1 3.1 0 0 1 6.2 0v2H8.9V6z"/></svg>';
const iconLockOpen='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 17a2 2 0 0 0 2-2 2 2 0 0 0-2-2 2 2 0 0 0-2 2 2 2 0 0 0 2 2zm6-9h-1V6a5 5 0 0 0-5-5 5 5 0 0 0-5 5v.08A6 6 0 0 0 3 12v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zM9 6a3 3 0 0 1 6 0v2H9V6z"/></svg>';
/* Entrada de privacidad del menú: la misma para una nota y para una carpeta
   (en la carpeta el efecto arrastra a todo lo que cuelga). Si lo privado se
   hereda de una carpeta de arriba no hay interruptor que ofrecer: quitarle la
   marca propia no lo publicaría, así que se dice dónde está el interruptor de
   verdad en vez de enseñar un botón que engaña. */
function ctxPrivateEntry(it){
  if(!window.COGNY.isOwner) return '';
  const what = it.type==='folder' ? 'la carpeta' : 'la nota';
  if(it.private_inherited)
    return `<div class="ctx-hint">${iconLockClosed}Privada por su carpeta</div>`;
  return it.private
    ? `<button data-act="unset-private">${iconLockOpen}Hacer pública ${what}</button>`
    : `<button data-act="set-private">${iconLockClosed}Hacer privada ${what}</button>`;
}
function showCtxMenu(e,it){
  const m=$('ctx-menu'); let html='';
  if(it.type==='folder'){
    if(CAN_WRITE){
      html+=`<button data-act="new-note">${iconNote.replace('ico','')}Nueva nota aquí</button>`;
      html+=`<button data-act="new-folder">${iconFolder(false).replace('ico','')}Nueva subcarpeta</button>`;
    }
    const priv=ctxPrivateEntry(it);
    if(priv) html+=(CAN_WRITE?'<div class="ctx-sep"></div>':'')+priv;
    if(CAN_WRITE || priv) html+='<div class="ctx-sep"></div>';
  }
  if(it.type==='note'){
    html+=`<button data-act="open-new-tab"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>Abrir en nueva pestaña</button><div class="ctx-sep"></div>`;
    const pdfIco=`<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zM8 13h1.5a1.5 1.5 0 0 1 0 3H9v2H8v-5zm1.5 2a.5.5 0 0 0 0-1H9v1h.5zM12 13h1.5a1.5 1.5 0 0 1 1.5 1.5v2A1.5 1.5 0 0 1 13.5 18H12v-5zm1 4a.5.5 0 0 0 .5-.5v-2a.5.5 0 0 0-.5-.5v3zm3-4h2v1h-1v1h1v1h-1v2h-1v-5z"/></svg>`;
    const docIco=`<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zM7 12.25h10v1.5H7v-1.5zm0 3h10v1.5H7v-1.5zm0 3h7v1.5H7v-1.5z"/></svg>`;
    html+=`<button data-act="pdf">${pdfIco}Exportar a PDF…</button>
    <button data-act="doc">${docIco}Exportar a DOCX</button>
    <button data-act="images"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>Exportar imágenes (.zip)</button>
    ${CAN_WRITE ? `<button data-act="share"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81a3 3 0 1 0-3-3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9a3 3 0 1 0 0 6c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92 1.61 0 2.92-1.31 2.92-2.92s-1.31-2.92-2.92-2.92z"/></svg>Compartir</button>` : ''}
    ${ctxPrivateEntry(it)}
    ${CAN_WRITE ? `<button data-act="move"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 11h10v-3l6 4-6 4v-3H3z"/><path d="M21 5v14h-2V5z"/></svg>Mover a carpeta…</button>` : ''}<div class="ctx-sep"></div>`;
  }
  if(CAN_WRITE){
  html+=`<button data-act="rename"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>Renombrar</button>`;
  html+=`<button data-act="delete" class="danger"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>Borrar</button>`;
  }
  // Con acceso de sólo lectura sobre un adjunto no queda ninguna acción:
  // mejor no abrir el menú que enseñar un recuadro vacío.
  if(!html.trim()){ hideCtx(); return; }
  m.setAttribute('role','menu');
  m.innerHTML=html; m.style.display='block';
  m.style.left=Math.min(e.clientX, window.innerWidth-190)+'px';
  m.style.top=Math.min(e.clientY, window.innerHeight-m.offsetHeight-10)+'px';
  const _ctxBtns=[...m.querySelectorAll('button')];
  _ctxBtns.forEach((b,_ci)=>{
    b.setAttribute('role','menuitem');
    b.setAttribute('tabindex',_ci===0?'0':'-1');
    b.addEventListener('keydown',_ek=>{
      if(_ek.key==='ArrowDown'){_ek.preventDefault();_ctxBtns[(_ci+1)%_ctxBtns.length].focus();}
      if(_ek.key==='ArrowUp'){_ek.preventDefault();_ctxBtns[(_ci-1+_ctxBtns.length)%_ctxBtns.length].focus();}
      if(_ek.key==='Escape'){_ek.preventDefault();hideCtx();}
    });
    b.onclick=()=>{ hideCtx(); const a=b.dataset.act;
      if(a==='new-note') newNote(it.path); else if(a==='new-folder') newFolder(it.path);
      else if(a==='open-new-tab') openInNewTab(it.path);
      else if(a==='pdf') openPdfModal(it);
      else if(a==='doc') exportNoteDoc(it);
      else if(a==='images') exportNoteImages(it);
      else if(a==='share') openShareModal(it);
      else if(a==='set-private') togglePrivate(it, true);
      else if(a==='unset-private') togglePrivate(it, false);
      else if(a==='move') openMoveModal(it);
      else if(a==='rename') renameItem(it); else if(a==='delete') deleteItem(it); };
  });
  setTimeout(()=>_ctxBtns[0]?.focus(),20);
}
function hideCtx(){ $('ctx-menu').style.display='none'; }
document.addEventListener('click', e=>{ if(!e.target.closest('#ctx-menu')) hideCtx(); });
document.addEventListener('scroll', hideCtx, true);

/* (Los clics de wikilink/tag/embed se gestionan en initEditor, sobre el editor CM.) */

/* ════════════ Compartir nota (enlace público) ════════ */
let shareItem = null;
let shareWriteOn = false;
/* Último estado que dio el servidor para el enlace abierto (null = no hay
   enlace). `expires_at` llega en cualquier enlace con caducidad, también en
   los de lectura; con él se pinta la cuenta atrás sin volver a preguntar. */
let shareState = null;
let shareTicker = null;
/* Los valores iniciales son sólo un fallback: `share/status` y
   `share/create` mandan `limits` y son la fuente de verdad. */
let shareLimits = { min_minutes: 1, max_minutes: 1440, default_minutes: 10 };
let shareDurationMinutes = shareLimits.default_minutes;
let shareDurationForever = false;
let shareDurationTouched = false;

function closeShareModal(){
  $('share-modal').classList.remove('show');
  shareItem = null;
  if(shareTicker){ clearInterval(shareTicker); shareTicker=null; }
}

/* Con duraciones de horas, "144:00" no dice mucho: pasamos a h/min/s. */
function fmtShareRemaining(ms){
  const total = Math.max(0, Math.ceil(ms/1000));
  const h = Math.floor(total/3600);
  const m = Math.floor((total%3600)/60);
  const s = total%60;
  return h
    ? h + ' h ' + String(m).padStart(2,'0') + ' min ' + String(s).padStart(2,'0') + ' s'
    : m + ':' + String(s).padStart(2,'0');
}

function fmtMinutes(min){
  min = Math.max(1, Math.round(Number(min) || shareLimits.default_minutes));
  if(min < 60) return min + (min===1 ? ' minuto' : ' minutos');
  if(min >= 1440 && min % 1440 === 0){
    const d = min/1440;
    return d + (d===1 ? ' día' : ' días');
  }
  const h = Math.floor(min/60), rest = min%60;
  return h + (h===1 ? ' hora' : ' horas') + (rest ? ' ' + rest + ' min' : '');
}

function updateUnitConstraints(){
  const unit = $('share-duration-unit').value;
  const field = $('share-duration-value');
  if(unit === 'forever'){
    field.disabled = true;   // «sin caducidad» no lleva número
    return;
  }
  field.disabled = false;
  if(unit === 'hours'){
    field.min = String(1/60);
    field.max = String(shareLimits.max_minutes/60);
    field.step = 'any';
  }else{
    field.min = String(shareLimits.min_minutes);
    field.max = String(shareLimits.max_minutes);
    field.step = '1';
  }
}

/* Lo que el usuario ha escrito, convertido a minutos enteros. El servidor
   vuelve a validar; esto es sólo para no mandar basura y avisar al instante. */
function readDuration(){
  if($('share-duration-unit').value === 'forever') return {forever: true};
  const field = $('share-duration-value');
  const raw = field.value.trim();
  const num = Number(raw);
  if(raw === '' || !Number.isFinite(num) || num <= 0){
    return {error: 'Introduce una duración válida.'};
  }
  const minutes = Math.round(num * ($('share-duration-unit').value === 'hours' ? 60 : 1));
  if(minutes < shareLimits.min_minutes || minutes > shareLimits.max_minutes){
    return {error: 'Entre ' + fmtMinutes(shareLimits.min_minutes) + ' y ' +
                   fmtMinutes(shareLimits.max_minutes) + '.'};
  }
  return {minutes: minutes};
}

function updateDurationUI(){
  const result = readDuration();
  const msg = result.error || '';
  const box = $('share-duration-error');
  box.textContent = msg;
  box.hidden = !msg;
  $('share-duration-value').setAttribute('aria-invalid', msg ? 'true' : 'false');
  if(!msg){
    shareDurationForever = result.forever === true;
    shareDurationMinutes = shareDurationForever ? null : result.minutes;
  }
  $('share-duration-row').classList.toggle('forever', shareDurationForever);
  refreshShareBlurb();
}

/* Pone el campo en la unidad más legible: 120 minutos se muestra como 2 horas,
   90 se queda en minutos. Nunca sale de los límites del servidor. */
function setDuration(minutes){
  if(minutes === null){
    shareDurationForever = true;
    shareDurationMinutes = null;
    $('share-duration-unit').value = 'forever';
    $('share-duration-value').value = '';
    updateUnitConstraints();
    updateDurationUI();
    return;
  }
  shareDurationForever = false;
  const m = Math.min(shareLimits.max_minutes,
                     Math.max(shareLimits.min_minutes,
                              Math.round(Number(minutes) || shareLimits.default_minutes)));
  shareDurationMinutes = m;
  $('share-duration-unit').value = (m >= 60 && m % 60 === 0) ? 'hours' : 'minutes';
  updateUnitConstraints();
  $('share-duration-value').value =
    $('share-duration-unit').value === 'hours' ? String(m/60) : String(m);
  updateDurationUI();
}

function applyLimits(limits){
  const pick = (key, fallback) => {
    const v = Number(limits && limits[key]);
    return Number.isFinite(v) && v > 0 ? Math.round(v) : fallback;
  };
  shareLimits = {
    min_minutes: pick('min_minutes', shareLimits.min_minutes),
    max_minutes: pick('max_minutes', shareLimits.max_minutes),
    default_minutes: pick('default_minutes', shareLimits.default_minutes),
  };
  shareLimits.max_minutes = Math.max(shareLimits.max_minutes, shareLimits.min_minutes);
  shareLimits.default_minutes = Math.min(
    Math.max(shareLimits.default_minutes, shareLimits.min_minutes),
    shareLimits.max_minutes);
  document.querySelectorAll('#share-duration-row [data-minutes]').forEach(btn=>{
    const m = Number(btn.dataset.minutes);
    btn.hidden = m < shareLimits.min_minutes || m > shareLimits.max_minutes;
  });
  $('share-duration-help').textContent =
    'El enlace dejará de funcionar pasado ese tiempo. Entre ' +
    fmtMinutes(shareLimits.min_minutes) + ' y ' + fmtMinutes(shareLimits.max_minutes) +
    '. En modo lectura también puedes elegir «sin caducidad».';
  if(!shareDurationTouched) setDuration(shareLimits.default_minutes);
  else updateDurationUI();
}

/* Pinta la línea de estado a partir de `shareState`. Se vuelve a llamar cada
   segundo mientras el modal está abierto, así que la cuenta atrás del enlace
   editable baja sola y, al llegar a cero, la nota aparece como "no compartida"
   sin esperar a reabrir el modal. El servidor hace lo mismo por su cuenta: a
   partir de ese momento `/s/<token>/` responde 404. */
function renderShareStatus(){
  const dot = $('share-status-text').parentElement;
  if(!shareState){
    $('share-link-field').value = '';
    $('share-status-text').textContent = 'No compartida · pulsa Guardar para generar el enlace';
    $('share-stop').style.display = 'none';
    dot.classList.remove('expired');
    return;
  }
  const remaining = shareState.expires_at
    ? new Date(shareState.expires_at).getTime() - Date.now()
    : null;
  if(remaining !== null && remaining <= 0){
    $('share-link-field').value = '';
    $('share-status-text').textContent = 'Enlace caducado · la nota ha dejado de estar compartida';
    $('share-stop').style.display = 'none';
    dot.classList.add('expired');
    return;
  }
  let txt = 'Enlace activo · ' + (shareState.can_write ? 'lectura y escritura' : 'sólo lectura');
  if(remaining !== null) txt += ' · caduca en ' + fmtShareRemaining(remaining);
  else txt += ' · sin caducidad';
  $('share-link-field').value = shareState.url || '';
  $('share-status-text').textContent = txt;
  $('share-stop').style.display = '';
  dot.classList.remove('expired');
}

function startShareTicker(){
  if(shareTicker) clearInterval(shareTicker);
  shareTicker = setInterval(renderShareStatus, 1000);
}

/* El encabezado, el aviso y el interruptor dicen SIEMPRE qué permite el
   enlace tal y como está configurado ahora mismo: prometer "modo lectura" con
   la escritura encendida —o "10 minutos" con 4 horas elegidas— sería la peor
   manera de enterarse. */
function refreshShareBlurb(){
  const dur = shareDurationForever ? null : fmtMinutes(shareDurationMinutes);
  // La pista del interruptor siempre habla de escritura, aunque ahora esté
  // apagado: si el enlace actual no caduca, mostramos la duración que se
  // aplicaría al encenderlo, no «caduca en sin caducidad».
  const writeDur = dur || fmtMinutes(shareLimits.default_minutes);
  $('share-blurb').textContent = shareWriteOn
    ? 'Cualquiera con el enlace podrá leer y editar esta nota, sin cuenta. Caduca en ' + writeDur + '.'
    : 'Cualquiera con el enlace podrá ver esta nota en modo lectura, sin necesidad de cuenta. ' +
      (dur ? 'Caduca en ' + dur + '.' : 'Sin caducidad.');
  $('share-write-hint').textContent =
    'Quien tenga el enlace podrá escribir en la nota, sin cuenta · caduca en ' + writeDur;
  $('share-warn-ttl').textContent = writeDur;
  $('share-write-warn').classList.toggle('show', shareWriteOn);
}

function setShareWrite(on){
  // En modo escritura no existe «sin caducidad»: al encenderlo volvemos a la
  // duración por defecto en lugar de dejar un enlace editable eterno.
  if(on && shareDurationForever) setDuration(shareLimits.default_minutes);
  shareWriteOn = on;
  $('share-duration-unit').querySelector('[value="forever"]').disabled = on;
  $('share-write-switch').classList.toggle('on', on);
  $('share-write-switch').setAttribute('aria-checked', String(on));
  refreshShareBlurb();
}

async function openShareModal(it){
  shareItem = it;
  shareState = null;
  shareDurationForever = false;
  shareDurationTouched = false;
  $('share-modal').classList.add('show');
  $('share-loading').style.display=''; $('share-body').style.display='none';
  $('share-save').disabled = true; $('share-stop').style.display='none';
  setShareWrite(true);            // por defecto se comparte ya editable
  renderShareStatus();
  startShareTicker();
  try{
    // Si la nota aún no tiene enlace, se crea en el acto con escritura y la
    // duración por defecto: el enlace aparece listo para copiar sin tener que
    // pulsar "Guardar" primero. Si ya había enlace se respeta lo tuviera
    // configurado: ni se vuelve editable al abrir el modal ni se le añade
    // caducidad a una lectura que la tenía desactivada.
    const res = await fetch('/api/notes/share/status?path='+encodeURIComponent(it.path)).then(r=>r.json());
    applyLimits(res.limits);
    if(res.shared){
      shareState = res;
      setShareWrite(!!res.can_write);
      if(res.duration_minutes) setDuration(res.duration_minutes);
      else if(!res.can_write) setDuration(null);   // lectura sin caducidad
    }else{
      const created = await api('/api/notes/share/create',
                                {path: it.path, can_write: true});
      if(created.error){
        $('share-status-text').textContent = created.error;
        return;
      }
      applyLimits(created.limits);
      shareState = created;
      setShareWrite(true);
      if(created.duration_minutes) setDuration(created.duration_minutes);
    }
    renderShareStatus();
  }catch(e){
    $('share-status-text').textContent = 'Error al consultar el estado del enlace';
  }finally{
    $('share-loading').style.display='none'; $('share-body').style.display='';
    $('share-save').disabled = false;
  }
}

$('share-write-toggle-row').addEventListener('click', ()=>setShareWrite(!shareWriteOn));

$('share-duration-value').addEventListener('input', ()=>{
  shareDurationTouched = true;
  updateDurationUI();
});
$('share-duration-unit').addEventListener('change', ()=>{
  shareDurationTouched = true;
  if($('share-duration-unit').value === 'forever'){
    setDuration(null);
    return;
  }
  // El número visible está en la unidad antigua: recalcula desde los minutos
  // ya conocidos para que 10 minutos no se convierta en 10 horas.
  setDuration(shareDurationMinutes);
});
document.querySelectorAll('#share-duration-row [data-minutes]').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    shareDurationTouched = true;
    setDuration(Number(btn.dataset.minutes));
  });
});

$('share-save').addEventListener('click', async ()=>{
  if(!shareItem) return;
  const result = readDuration();
  if(result.error){
    updateDurationUI();
    $('share-duration-value').focus();
    return;
  }
  // La duración se envía en los dos modos: antes sólo se enviaba al compartir
  // para editar, por eso una nota compartida en lectura no podía limitarse.
  const forever = result.forever === true;
  if(forever && shareWriteOn){
    alert('El enlace con escritura debe tener caducidad');
    return;
  }
  const minutes = forever ? 'forever' : result.minutes;
  if(!forever) shareDurationMinutes = minutes;
  const btn=$('share-save'); btn.disabled=true; btn.textContent='Guardando…';
  try{
    const body = {path: shareItem.path, can_write: shareWriteOn, duration_minutes: minutes};
    const res = await api('/api/notes/share/create', body);
    if(res.error){ alert(res.error); return; }
    applyLimits(res.limits);
    if(res.duration_minutes) setDuration(res.duration_minutes);
    else setDuration(null);          // lectura sin caducidad
    shareState = res;
    renderShareStatus();
  }catch(e){
    alert('Error de red al compartir la nota');
  }finally{
    btn.disabled=false; btn.textContent='Guardar';
  }
});

$('share-copy-btn').addEventListener('click', async ()=>{
  const val=$('share-link-field').value; if(!val) return;
  try{ await navigator.clipboard.writeText(val); }
  catch(_){ $('share-link-field').select(); try{document.execCommand('copy');}catch(__){} }
  const btn=$('share-copy-btn'); const orig=btn.textContent;
  btn.textContent='¡Copiado!'; btn.classList.add('copied');
  setTimeout(()=>{ btn.textContent=orig; btn.classList.remove('copied'); }, 1400);
});

$('share-stop').addEventListener('click', async ()=>{
  if(!shareItem) return;
  if(!confirm('¿Dejar de compartir esta nota? El enlace actual dejará de funcionar.')) return;
  const res = await api('/api/notes/share/revoke', {path: shareItem.path});
  if(res.error){ alert(res.error); return; }
  closeShareModal();
});

$('share-cancel').addEventListener('click', closeShareModal);
$('share-modal').addEventListener('click', e=>{ if(e.target===$('share-modal')) closeShareModal(); });

/* ════════════ Mover nota a otra carpeta (modal con buscador) ════════════
   Reutiliza moveItem() (la misma función que ya usa el arrastrar-y-soltar del
   árbol) — este modal es sólo una forma alternativa de elegir el destino. */
let moveModalItem = null;
function closeMoveModal(){ $('move-modal').classList.remove('show'); moveModalItem=null; }
function openMoveModal(it){
  moveModalItem = it;
  $('move-modal-note-name').textContent = it.name;
  $('move-search-input').value = '';
  renderMoveFolderList('');
  $('move-modal').classList.add('show');
  setTimeout(()=>$('move-search-input').focus(), 20);
}
function renderMoveFolderList(filter){
  const wrap = $('move-folder-list');
  const currentParent = moveModalItem.path.split('/').slice(0,-1).join('/');
  const folders = [{path:'', label:'Raíz de la bóveda'}]
    .concat(allFolderPaths(TREE, []).sort((a,b)=>a.localeCompare(b,'es')).map(p=>({path:p, label:p.split('/').join(' / ')})));
  const q = filter.trim().toLowerCase();
  const filtered = q ? folders.filter(f=>f.label.toLowerCase().includes(q)) : folders;
  wrap.innerHTML='';
  if(!filtered.length){ wrap.innerHTML='<div class="tree-empty">Sin carpetas que coincidan</div>'; return; }
  const frag=document.createDocumentFragment();
  filtered.forEach(f=>{
    const isCurrent = f.path===currentParent;
    const row=document.createElement('div');
    row.className='tree-row move-folder-row'+(isCurrent?' active':'');
    row.setAttribute('role','option');
    row.setAttribute('tabindex','0');
    row.dataset.path=f.path;
    row.innerHTML = iconFolder(false) + '<span class="label">'+esc(f.label)+'</span>' + (isCurrent ? '<span class="move-folder-current">Carpeta actual</span>' : '');
    row.addEventListener('click', ()=>moveToFolder(f.path));
    row.addEventListener('keydown', e=>{
      if(e.key==='Enter'||e.key===' '){ e.preventDefault(); moveToFolder(f.path); }
    });
    frag.appendChild(row);
  });
  wrap.appendChild(frag);
}
async function moveToFolder(targetPath){
  const it = moveModalItem;
  if(!it) return;
  closeMoveModal();
  const currentParent = it.path.split('/').slice(0,-1).join('/');
  if(targetPath===currentParent) return;   // ya está ahí: nada que hacer
  const newPath = await moveItem(it, targetPath);
  if(!newPath) return;
  await loadTree(); renderTabs();
  // Mismo aviso visual que el resto de acciones de localizar/mover en el árbol.
  setTimeout(()=>{
    const row=document.querySelector('.tree-row[data-path="'+cssEsc(newPath)+'"]');
    if(!row) return;
    row.scrollIntoView({behavior:'smooth', block:'nearest'});
    row.classList.remove('flash-locate'); void row.offsetWidth; row.classList.add('flash-locate');
  }, 60);
}
$('move-search-input').addEventListener('input', e=>renderMoveFolderList(e.target.value));
$('move-cancel').addEventListener('click', closeMoveModal);
$('move-modal').addEventListener('click', e=>{ if(e.target===$('move-modal')) closeMoveModal(); });

/* ════════════ Imágenes: clic derecho → Eliminar (borra el archivo y la referencia) ════════════ */
const iconTrash='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>';
// Quita del texto TODAS las referencias a un adjunto por su nombre de archivo,
// tanto embeds de Obsidian ![[archivo]] (con |tamaño o #sección) como imágenes ![](ruta).
function stripImageRefs(text, basename){
  const b=basename.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  text=text.replace(new RegExp('!\\[\\[[^\\]\\n]*'+b+'[^\\]\\n]*\\]\\]','gi'),'');
  text=text.replace(new RegExp('!\\[[^\\]\\n]*\\]\\([^)\\n]*'+b+'[^)\\n]*\\)','gi'),'');
  return text.replace(/\n{3,}/g,'\n\n');
}
// Deduce la ruta del adjunto a partir de la imagen pulsada (embed o imagen normal).
function imageInfoFromEl(img){
  let path=null;
  const emb=img.closest('.internal-embed');
  if(emb && emb.dataset.target){
    const nm=emb.dataset.target.split('|')[0].split('#')[0].trim();
    const f=findFileByName(nm); if(f) path=f.path;
  }
  if(!path){ const src=img.getAttribute('src')||''; const m=src.match(/[?&]path=([^&]+)/); if(m) path=decodeURIComponent(m[1]); }
  return path ? {path, name:path.split('/').pop()} : null;
}
const iconDownload='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"/></svg>';
// Descarga el adjunto con su nombre original (mismo origen → respeta `download`).
function downloadImage(info){
  const a=document.createElement('a');
  a.href=assetUrl(info.path); a.download=info.name||'imagen';
  document.body.appendChild(a); a.click(); a.remove();
}
function showImageCtxMenu(e, info){
  const m=$('ctx-menu');
  // Descargar está disponible también en solo lectura; borrar requiere escritura.
  // Borrar: dos pasos DENTRO del propio menú (sin confirm() del navegador, que no es
  // fiable en PWA/algunos navegadores): "Borrar imagen" → "¿Seguro? Sí, borrar".
  m.innerHTML=`<button data-act="dl-img">${iconDownload}Descargar imagen</button>`
    +(CAN_WRITE?`<button data-act="del-img" class="danger">${iconTrash}Borrar imagen</button>`:'');
  m.style.display='block';
  m.style.left=Math.min(e.clientX, window.innerWidth-185)+'px';
  m.style.top=Math.min(e.clientY, window.innerHeight-m.offsetHeight-10)+'px';
  m.querySelector('[data-act="dl-img"]').onclick=(ev)=>{ ev.stopPropagation(); hideCtx(); downloadImage(info); };
  const del=m.querySelector('[data-act="del-img"]'); if(!del) return;
  del.onclick=(ev)=>{
    ev.stopPropagation();   // evita que el clic global cierre el menú al reemplazar su contenido
    m.innerHTML=`<button data-act="del-yes" class="danger">${iconTrash}¿Seguro? Sí, borrar</button>`;
    m.querySelector('[data-act="del-yes"]').onclick=(ev2)=>{ ev2.stopPropagation(); hideCtx(); deleteImage(info); };
  };
}
async function deleteImage(info){
  if(!guardWrite()) return;
  if(!info || !current) return;
  setStatus('Borrando imagen…', false);
  const res=await api('/api/notes/delete',{path:info.path});
  if(res && res.error){ alert(res.error); setStatus('Error al borrar', false); return; }
  const text=stripImageRefs(editorText(), info.name);
  if(ED && editorForPath===current.path) ED.set(text); else current.content=text;
  dirty=true; await saveNow();
  await loadTree();
  setStatus('Imagen borrada', true);
}
// (El menú contextual de imagen se engancha en initEditor, sobre el editor CM.)

/* ════════════ Imágenes: pegar / arrastrar / insertar ════════════ */
function insertIntoEditor(text){ if(ED){ ED.insert(text); onEdit(); } }
function uploadAsset(file){
  const fd=new FormData(); fd.append('file', file, file.name||'image.png'); fd.append('csrfmiddlewaretoken', CSRF);
  // Sin parámetro de carpeta: el backend (vault.save_upload) guarda SIEMPRE en
  // `Adjuntos/`, sin que el usuario elija nada. Sí mandamos la nota actual:
  // el backend registra con ella el dueño del adjunto, para poder resolverlo
  // en el enlace público sólo desde esta misma nota (ver _resolve_asset_ref).
  if(current) fd.append('note', current.path);
  const ctrl=new AbortController();
  // Si la red se cae a mitad de subida, sin esto `imgBusy`/la cola se quedaba
  // colgada para siempre (fetch sin timeout) y ninguna imagen más se podía
  // pegar hasta recargar la página.
  const timer=setTimeout(()=>ctrl.abort(), 30000);
  return fetch('/api/notes/upload',{method:'POST', body:fd, signal:ctrl.signal})
    .then(r=>r.json())
    .finally(()=>clearTimeout(timer));
}
// Cola (en vez de un simple flag "ocupado"): si llega una imagen mientras se
// sube la anterior —pegar varias rápido, o pegar justo cuando una tarda por
// red lenta— antes se descartaba en silencio ("a veces no pega la imagen").
// Ahora se encola y sube en orden, sin perder ninguna.
let imgQueue=Promise.resolve();
function handleImageFile(file){
  if(!guardWrite()) return imgQueue;
  if(!file || !file.type.startsWith('image/')) return imgQueue;
  if(!current){ alert('Abre o crea una nota antes de añadir una imagen.'); return imgQueue; }
  imgQueue=imgQueue.then(()=>uploadQueuedImage(file));
  return imgQueue;
}
async function uploadQueuedImage(file){
  setStatus('Subiendo imagen…', false);
  try{
    const res=await uploadAsset(file);
    if(res && res.success){
      await loadTree();             // refresca el índice ANTES de insertar, así el embed resuelve al renderizar
      insertIntoEditor('\n![['+res.name+']]\n');
      setStatus('Imagen añadida', true);
    } else { alert((res&&res.error)||'No se pudo subir la imagen'); setStatus('Editando…', false); }
  }catch(e){ alert('Error al subir la imagen'); setStatus('Editando…', false); }
}
async function handleImageFiles(files){
  for(const f of files){ if(f.type.startsWith('image/')) await handleImageFile(f); }
}
// (Pegar / arrastrar imágenes se engancha en initEditor, sobre el editor CM.)
// Botón de la barra + selector (esencial en móvil)
$('asset-file').addEventListener('change', e=>{ handleImageFiles([...e.target.files]); e.target.value=''; });

// Alternar lectura / edición (botón ojo/lápiz junto a «Guardado»).
$('btn-view-toggle').addEventListener('click', toggleViewMode);

// Lupa de búsqueda dentro de la nota (barra superior, junto a formato/flechas).
nfEls();
NF.btn.addEventListener('click', ()=>toggleNoteFind());
NF.input.addEventListener('input', ()=>{
  NF.q=NF.input.value; NF.index=0;
  nfRefresh({debounce:true,scroll:false});   // no reescanear la nota en cada tecla
});
NF.input.addEventListener('keydown', e=>{
  if(e.key==='Enter'){ e.preventDefault(); nfStep(e.shiftKey?-1:1); }
  else if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); closeNoteFind(); }
});
NF.caseBtn.addEventListener('click', ()=>{
  clearTimeout(NF.timer); NF.timer=null;
  NF.caseSensitive=!NF.caseSensitive;
  NF.caseBtn.setAttribute('aria-pressed',NF.caseSensitive?'true':'false');
  NF.index=0; NF.input.focus(); nfApply(false);
});
if(NF.wordBtn) NF.wordBtn.addEventListener('click', ()=>{
  clearTimeout(NF.timer); NF.timer=null;
  NF.wholeWord=!NF.wholeWord;
  NF.wordBtn.setAttribute('aria-pressed',NF.wholeWord?'true':'false');
  NF.index=0; NF.input.focus(); nfApply(false);
});
NF.prev.addEventListener('click', ()=>{ nfStep(-1); NF.input.focus(); });
NF.next.addEventListener('click', ()=>{ nfStep(+1); NF.input.focus(); });
$('note-find-close').addEventListener('click', ()=>closeNoteFind());
// Navegación desde la nota renderizada en modo lectura (wikilinks, etiquetas, embeds, imágenes).
$('cm-reader').addEventListener('click', async e=>{
  const im=e.target.closest('img');
  if(im){ e.preventDefault(); openLightbox(im.src); return; }
  const wl=e.target.closest('.wikilink');
  if(wl){ const name=(wl.dataset.target||'').split('#')[0].split('|')[0].trim();
    const f=findFileByName(name); if(f) openNote(f.path); return; }
  const tg=e.target.closest('.tag-pill');
  if(tg){ toggleSearch(true); $('vault-search-input').value='#'+tg.dataset.tag; syncSearchClear(); renderTree(); return; }
  const op=e.target.closest('.embed-title[data-open]');
  if(op){ openNote(op.dataset.open); }
});

// Flechas atrás/adelante: navegan por el historial de notas abiertas.
$('btn-nav-back').addEventListener('click', ()=>navStep(-1));
$('btn-nav-fwd').addEventListener('click', ()=>navStep(+1));
updateNavButtons();

/* ════════════ Barra de formato (estilo Word) ════════════ */
// Envuelve la selección (negrita, cursiva, código en línea, enlace…).
function fmtWrap(before, after, placeholder){
  if(!ED){ return; }
  const view=ED.view, sel=view.state.selection.main;
  const has=sel.from!==sel.to;
  const text=has?view.state.sliceDoc(sel.from, sel.to):(placeholder||'');
  view.dispatch({
    changes:{from:sel.from, to:sel.to, insert:before+text+after},
    selection:{anchor:sel.from+before.length, head:sel.from+before.length+text.length}
  });
  view.focus(); onEdit();
}
// Prefija la línea actual (encabezados, citas, listas).
function fmtLinePrefix(prefix){
  if(!ED){ return; }
  const view=ED.view, sel=view.state.selection.main;
  const line=view.state.doc.lineAt(sel.from);
  view.dispatch({
    changes:{from:line.from, to:line.from, insert:prefix},
    selection:{anchor:sel.from+prefix.length}
  });
  view.focus(); onEdit();
}
// Inserta un bloque en su propia línea (tabla, bloque de código, callout…).
function fmtBlock(text){
  if(!ED){ return; }
  const view=ED.view, sel=view.state.selection.main;
  const lead=(sel.from>0 && view.state.sliceDoc(sel.from-1, sel.from)!=='\n')?'\n':'';
  ED.insert(lead+text);
  onEdit();
}
function fmtCallout(type){
  const titles={info:'Información',tip:'Consejo',success:'Éxito',warning:'Aviso',
    danger:'Peligro',note:'Nota',question:'Pregunta',example:'Ejemplo',
    quote:'Cita',abstract:'Resumen'};
  fmtBlock('> [!'+type+'] '+(titles[type]||'Título')+'\n> Escribe aquí el contenido.\n');
}
// Nota al pie: inserta la referencia [^n] en el cursor y su definición al final del documento.
function fmtFootnote(){
  if(!ED){ return; }
  const view=ED.view, sel=view.state.selection.main, docLen=view.state.doc.length;
  const used=(view.state.doc.toString().match(/\[\^\d+\]:/g)||[]).length;
  const id=used+1, ref='[^'+id+']';
  const tail=(docLen>0?'\n\n':'')+ref+': Escribe aquí la nota al pie.';
  view.dispatch({
    changes:[{from:sel.from, to:sel.to, insert:ref}, {from:docLen, insert:tail}],
    selection:{anchor:sel.from+ref.length}
  });
  view.focus(); onEdit();
}
// Propiedades (frontmatter YAML): solo al principio del documento.
function fmtFrontmatter(){
  if(!ED){ return; }
  const view=ED.view;
  if(/^---\r?\n/.test(view.state.doc.toString())){
    alert('La nota ya empieza con propiedades (frontmatter).'); return;
  }
  const fm='---\ntitulo: Mi nota\ntags: ejemplo\n---\n\n';
  view.dispatch({changes:{from:0, to:0, insert:fm}, selection:{anchor:12, head:19}});
  view.focus(); onEdit();
}
const FMT_ACTIONS={
  h1:()=>fmtLinePrefix('# '),
  h2:()=>fmtLinePrefix('## '),
  h3:()=>fmtLinePrefix('### '),
  h4:()=>fmtLinePrefix('#### '),
  bold:()=>fmtWrap('**','**','texto'),
  italic:()=>fmtWrap('*','*','texto'),
  strike:()=>fmtWrap('~~','~~','texto'),
  code:()=>fmtWrap('`','`','código'),
  highlight:()=>fmtWrap('==','==','resaltado'),
  ul:()=>fmtLinePrefix('- '),
  ol:()=>fmtLinePrefix('1. '),
  task:()=>fmtLinePrefix('- [ ] '),
  quote:()=>fmtLinePrefix('> '),
  codeblock:()=>fmtBlock('```bash\ncódigo aquí\n```\n'),
  table:()=>fmtBlock('| Columna 1 | Columna 2 | Columna 3 |\n|-----------|-----------|-----------|\n| Celda | Celda | Celda |\n| Celda | Celda | Celda |\n'),
  hr:()=>fmtBlock('\n---\n'),
  link:()=>fmtWrap('[','](https://)','texto'),
  image:()=>$('asset-file').click(),
  wikilink:()=>fmtWrap('[[',']]','Nombre de la nota'),
  tag:()=>fmtWrap('#','','etiqueta'),
  mathinline:()=>fmtWrap('$','$','x^2'),
  mathblock:()=>fmtBlock('$$\nf(x) = x^2 + 1\n$$\n'),
  footnote:()=>fmtFootnote(),
  mermaid:()=>fmtBlock('```mermaid\nflowchart TD\n  A[Inicio] --> B{¿Decisión?}\n  B -->|Sí| C[Opción 1]\n  B -->|No| D[Opción 2]\n```\n'),
  comment:()=>fmtWrap('%%','%%','comentario oculto'),
  frontmatter:()=>fmtFrontmatter(),
  calloutfold:()=>fmtBlock('> [!note]- Título plegable\n> Este contenido permanece oculto hasta hacer clic en el título.\n'),
};
(function initFormatBar(){
  const fbar=$('format-bar'), btn=$('btn-format');
  if(!fbar || !btn){ return; }
  btn.addEventListener('click', e=>{ e.stopPropagation();
    fbar.classList.toggle('open');
    if(fbar.classList.contains('open') && NF.open) closeNoteFind();   // un panel a la vez
  });
  // Evita que el editor pierda la selección al pulsar un botón de la barra.
  fbar.addEventListener('mousedown', e=>{ if(e.target.closest('button')) e.preventDefault(); });
  fbar.addEventListener('click', e=>{
    const b=e.target.closest('button'); if(!b){ return; }
    e.stopPropagation();
    if(!current){ alert('Abre o crea una nota antes de insertar elementos.'); return; }
    if(b.dataset.fmt && FMT_ACTIONS[b.dataset.fmt]){ FMT_ACTIONS[b.dataset.fmt](); }
    else if(b.dataset.call){ fmtCallout(b.dataset.call); }
    if(b.dataset.fmt!=='image'){ fbar.classList.remove('open'); }
  });
  document.addEventListener('click', e=>{
    if(!e.target.closest('#format-bar') && !e.target.closest('#btn-format'))
      fbar.classList.remove('open');
  });
  document.addEventListener('keydown', e=>{ if(e.key==='Escape') fbar.classList.remove('open'); });
})();

/* ════════════ Export / Import ════════════ */
let importFile=null;
function openImport(){ if(!guardWrite()) return; importFile=null; $('import-fname').style.display='none'; $('import-go').disabled=true;
  $('import-file').value=''; $('import-modal').classList.add('show'); }
function closeImport(){ $('import-modal').classList.remove('show'); }
$('import-cancel').addEventListener('click', closeImport);
$('import-drop').addEventListener('click', ()=>$('import-file').click());
$('import-file').addEventListener('change', e=>{ if(e.target.files.length) setImportFile(e.target.files[0]); });
['dragover','dragenter'].forEach(ev=>$('import-drop').addEventListener(ev, e=>{e.preventDefault(); $('import-drop').classList.add('hover');}));
['dragleave','drop'].forEach(ev=>$('import-drop').addEventListener(ev, e=>{e.preventDefault(); $('import-drop').classList.remove('hover');}));
$('import-drop').addEventListener('drop', e=>{ if(e.dataTransfer.files.length) setImportFile(e.dataTransfer.files[0]); });
const MAX_IMPORT_MB=1000;  // tope práctico vía subdominio uploads. (fuera de Cloudflare)
function setImportFile(f){ const ok=/\.(zip|md)$/i.test(f.name);
  if(!ok){ alert('Solo .zip o .md'); return; }
  importFile=f; const mb=f.size/1048576; const el=$('import-fname');
  el.innerHTML='📦 '+esc(f.name)+'  ('+mb.toFixed(1)+' MB)'+
    (mb>MAX_IMPORT_MB?'<br><span style="color:#f59e0b">⚠ Supera '+MAX_IMPORT_MB+' MB; puede que no se suba. Reduce las imágenes o divide la bóveda.</span>':'');
  el.style.display='block'; $('import-go').disabled=false; }
document.querySelectorAll('input[name=impmode]').forEach(r=>r.addEventListener('change', ()=>{
  document.querySelectorAll('#import-modal label').forEach(l=>l.classList.toggle('sel', l.dataset.mode===r.value && r.checked));}));
$('import-go').addEventListener('click', ()=>{
  if(!importFile) return;
  const btn=$('import-go'), bar=$('import-progress'), fill=bar.querySelector('span');
  btn.disabled=true; btn.textContent='Importando…'; bar.classList.add('show'); fill.style.width='0%';
  const fd=new FormData(); fd.append('file', importFile);
  fd.append('mode', document.querySelector('input[name=impmode]:checked').value); fd.append('csrfmiddlewaretoken', CSRF);
  const xhr=new XMLHttpRequest();
  xhr.open('POST', UPLOAD_BASE+'/api/notes/import');
  xhr.withCredentials=true;   // envía la cookie de sesión al subdominio uploads.
  xhr.upload.onprogress=e=>{ if(e.lengthComputable){ const p=Math.round(e.loaded/e.total*100);
    fill.style.width=p+'%'; btn.textContent=(p<100?'Subiendo '+p+'%':'Procesando…'); } };
  const done=()=>{ btn.textContent='Importar'; btn.disabled=false; bar.classList.remove('show'); };
  const tooBig=()=>'El archivo es demasiado grande para subirlo ('+(importFile.size/1048576).toFixed(0)+' MB). '+
    'El límite es ~'+MAX_IMPORT_MB+' MB. Reduce el tamaño de las imágenes de la bóveda o divídela en varias partes.';
  xhr.onload=async ()=>{
    let res={}; try{ res=JSON.parse(xhr.responseText); }catch(e){}
    if(xhr.status===413){ alert(tooBig()); done(); return; }
    if(xhr.status>=400 || res.error){ alert(res.error||('Error al importar ('+xhr.status+')')); done(); return; }
    closeImport(); done(); current=null;
    $('vault-toolbar').style.display='none'; $('vault-body').style.display='none'; $('vault-empty').style.display='flex';
    await loadTree();
    const _ep=$('vault-empty').querySelector('p'); const _eo=_ep.textContent;
    _ep.textContent='✓ Importadas '+(res.imported||0)+' notas · selecciona una para empezar';
    setTimeout(()=>{_ep.textContent=_eo;},5000);
  };
  xhr.onerror=()=>{ alert(importFile.size>MAX_IMPORT_MB*1048576 ? tooBig() : 'Error de red al importar. Revisa tu conexión e inténtalo de nuevo.'); done(); };
  xhr.send(fd);
});

/* ════════════ Wiring ════════════ */
// Ctrl/Cmd+S guarda ya (el editor CM gestiona escritura y tabulación).
document.addEventListener('keydown', e=>{ if((e.ctrlKey||e.metaKey)&&e.key==='s' && current){ e.preventDefault(); saveNow(); } });
document.addEventListener('keydown', e=>{
  if(!(e.ctrlKey||e.metaKey)||e.altKey) return;
  if(e.key==='k'){ e.preventDefault(); toggleSearch(true); }
  else if(e.key.toLowerCase()==='f' && !e.shiftKey){
    const _t=document.activeElement;
    if(_t && _t.tagName==='INPUT' && _t!==NF.input) return;   // no robes Ctrl+F a otros campos
    if(_t && _t.tagName==='TEXTAREA') return;
    if(!current || $('vault-toolbar').style.display==='none') return;   // sin nota: Ctrl+F del navegador
    e.preventDefault(); toggleNoteFind(true);
  }
  else if(e.key==='n'&&!e.shiftKey){
    const _t=document.activeElement;
    if(_t&&(_t.tagName==='INPUT'||_t.tagName==='TEXTAREA')) return;
    e.preventDefault(); newNote();
  }
});
// Lightbox: cerrar al pulsar o con Escape.
$('img-lightbox').addEventListener('click', closeLightbox);
// Backdrop click cierra modales secundarios
$('storage-modal').addEventListener('click',e=>{if(e.target===$('storage-modal'))$('storage-modal').classList.remove('show');});
document.addEventListener('keydown', e=>{
  if(e.key!=='Escape') return;
  if($('img-lightbox').classList.contains('show')){ closeLightbox(); return; }
  if($('storage-modal').classList.contains('show')){ $('storage-modal').classList.remove('show'); return; }
  if($('pdf-modal').classList.contains('show')){
    // Desde el editor de marca, Escape vuelve al selector de estilo (no cierra
    // el modal entero: perder el formulario a medias sería un mal sobresalto).
    if($('pdf-pane-edit').style.display!=='none'){ $('theme-back').click(); }
    else closePdfModal();
    return;
  }
  if($('share-modal').classList.contains('show')){ closeShareModal(); return; }
  if($('move-modal').classList.contains('show')){ closeMoveModal(); return; }
  if($('import-modal').classList.contains('show')){ $('import-cancel').click(); return; }
  if(NF.open){ closeNoteFind(); return; }
  if(!$('vault-settings-menu').classList.contains('hidden')){ closeVaultSettingsMenu(); $('btn-img-dir').focus(); return; }
});
$('btn-search').addEventListener('click', ()=>toggleSearch());
// Dropdown de ajustes de la bóveda
function toggleVaultSettingsMenu(e) {
  e.stopPropagation();
  const menu = $('vault-settings-menu');
  const nowHidden = menu.classList.toggle('hidden');
  $('btn-img-dir').setAttribute('aria-expanded', (!nowHidden).toString());
  if(!nowHidden) setTimeout(()=>menu.querySelector('button')?.focus(), 20);
}
function closeVaultSettingsMenu() {
  const menu = $('vault-settings-menu');
  if (menu) menu.classList.add('hidden');
}
$('btn-img-dir').addEventListener('click', toggleVaultSettingsMenu);
$('vault-settings-menu').addEventListener('keydown', e=>{
  const _vsmBtns=[...$('vault-settings-menu').querySelectorAll('button')];
  const _vi=_vsmBtns.indexOf(document.activeElement);
  if(e.key==='ArrowDown'){e.preventDefault();_vsmBtns[(_vi+1)%_vsmBtns.length]?.focus();}
  if(e.key==='ArrowUp'){e.preventDefault();_vsmBtns[(_vi-1+_vsmBtns.length)%_vsmBtns.length]?.focus();}
  if(e.key==='Escape'){e.preventDefault();closeVaultSettingsMenu();$('btn-img-dir').focus();}
});
$('vsm-export').addEventListener('click', () => { closeVaultSettingsMenu(); if(dirty) saveNow(); window.location='/api/notes/export'; });
$('vsm-import').addEventListener('click', () => { closeVaultSettingsMenu(); openImport(); });
$('vsm-storage').addEventListener('click', () => { closeVaultSettingsMenu(); openStorageModal(); });

/* ════════════ Modal de Almacenamiento ════════════ */
function fmtBytes(n) {
  n = +n || 0;
  const u = ['B','KB','MB','GB','TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(n < 10 && i > 0 ? 1 : 0) + ' ' + u[i];
}
async function openStorageModal() {
  $('storage-modal').classList.add('show');
  $('storage-body').style.display = 'none';
  $('storage-err').style.display = 'none';
  $('storage-loading').style.display = '';
  $('storage-progress').style.display = 'none';
  $('storage-result').style.display = 'none';
  try {
    const r = await fetch('/api/notes/storage').then(x => x.json());
    if (!r.success) throw new Error(r.error || 'Error');
    $('storage-loading').style.display = 'none';
    $('storage-body').style.display = '';
    renderStorageStats(r);
  } catch (e) {
    $('storage-loading').style.display = 'none';
    $('storage-err').textContent = e.message || 'No se pudo calcular el almacenamiento';
    $('storage-err').style.display = '';
  }
}
function renderStorageStats(s) {
  $('storage-total').textContent = fmtBytes(s.total_bytes);
  const tot = Math.max(1, s.total_bytes);
  // Barra apilada (segments)
  const segs = [
    {bytes: s.notes_bytes,  color: 'var(--storage-c-notes)'},
    {bytes: s.images_bytes, color: 'var(--storage-c-images)'},
    {bytes: s.other_bytes,  color: 'var(--storage-c-other)'},
  ];
  $('storage-stack').innerHTML = segs
    .map(seg => `<span style="width:${((seg.bytes/tot)*100).toFixed(2)}%;background:${seg.color}"></span>`)
    .join('');

  // Cards
  $('storage-notes-bytes').textContent  = fmtBytes(s.notes_bytes);
  $('storage-images-bytes').textContent = fmtBytes(s.images_bytes);
  $('storage-other-bytes').textContent  = fmtBytes(s.other_bytes);
  const f = (n, label) => `${n} ${label}${n === 1 ? '' : 's'}`;
  $('storage-notes-n').textContent  = f(s.n_notes,  'archivo');
  $('storage-images-n').textContent = f(s.n_images, 'archivo');
  $('storage-other-n').textContent  = f(s.n_other,  'archivo');

  const total = s.n_notes + s.n_images + s.n_other;
  $('storage-files').textContent   = f(total, 'archivo');
  $('storage-folders').textContent = `${s.n_folders} carpeta${s.n_folders===1?'':'s'}`;
}
$('storage-cancel').addEventListener('click', () => $('storage-modal').classList.remove('show'));

/* ── Optimizar imágenes (backup opcional + recode WebP + rewrite refs) ──── */
$('btn-optimize-images').addEventListener('click', async () => {
  const btn = $('btn-optimize-images');
  const wantsBackup = $('opt-backup-first').checked;
  const prev = btn.innerHTML;

  // 1) Confirmación
  const _confirmed = await confirmAsync(
    wantsBackup ? 'Optimizar imágenes' : '⚠ Sin backup previo',
    wantsBackup
      ? '¿Lanzar? Se descargará primero un backup ZIP y se recodificarán las imágenes ráster a WebP. Reversible importando el backup.'
      : 'Vas a optimizar SIN backup previo. Se recodificarán las imágenes a WebP. Esta acción NO es reversible automáticamente.',
    'Sí, optimizar'
  );
  if (!_confirmed) return;

  btn.disabled = true;
  $('storage-progress').style.display = '';
  $('storage-result').style.display = 'none';
  $('storage-err').style.display = 'none';

  // 2) Backup opcional
  if (wantsBackup) {
    btn.textContent = 'Descargando backup…';
    $('storage-progress-msg').textContent = 'Generando backup ZIP de toda la bóveda…';
    try {
      const r = await fetch('/api/notes/export');
      if (!r.ok) throw new Error('No se pudo generar el backup');
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `boveda-backup-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      $('storage-progress').style.display = 'none';
      alert('Error generando backup: ' + e.message + '\n\nNo se ha optimizado nada.');
      btn.disabled = false; btn.innerHTML = prev;
      return;
    }
  }

  // 3) Ejecutar bulk en streaming NDJSON con progreso real
  btn.textContent = 'Optimizando…';
  $('storage-progress-msg').textContent = 'Preparando…';
  // Pasar la barra a modo determinado
  const bar = document.querySelector('.storage-progress-bar-fill');
  bar.style.animation = 'none';
  bar.style.width = '0%';
  bar.style.left = '0';
  bar.style.transition = 'width .2s ease';

  let summary = null;
  try {
    const r = await fetch('/api/notes/optimize-images', { method: 'POST' });
    if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let upd;
        try { upd = JSON.parse(line); } catch (_) { continue; }
        handleOptimizeEvent(upd);
        if (upd.phase === 'done')  summary = upd;
        if (upd.phase === 'error') throw new Error(upd.error || 'Error');
      }
    }
    $('storage-progress').style.display = 'none';
    if (summary) {
      const out = $('storage-result');
      out.style.display = '';
      out.textContent = `${summary.converted} imágenes optimizadas, ${summary.skipped} omitidas. Ahorrado: ${fmtBytes(summary.saved_bytes)}.`;
    }
    // Refrescar stats y árbol
    const s = await fetch('/api/notes/storage').then(x => x.json());
    if (s.success) renderStorageStats(s);
    await loadTree();
    if (current) {
      const candidate = current.path.replace(/\.(jpe?g|png|bmp|tiff?|heic|avif)$/i, '.webp');
      if (candidate !== current.path) openNote(candidate);
    }
  } catch (e) {
    $('storage-progress').style.display = 'none';
    const err = $('storage-err');
    err.textContent = 'Error: ' + e.message;
    err.style.display = '';
  } finally {
    // Restaurar la barra al modo indeterminado para futuras ejecuciones.
    bar.style.transition = '';
    bar.style.width = '35%';
    bar.style.animation = '';
    btn.disabled = false;
    btn.innerHTML = prev;
  }

  function handleOptimizeEvent(u) {
    const msg = $('storage-progress-msg');
    const fill = document.querySelector('.storage-progress-bar-fill');
    switch (u.phase) {
      case 'scan':
        msg.textContent = 'Escaneando bóveda…';
        break;
      case 'start':
        msg.textContent = u.total === 0
          ? 'No hay imágenes ráster que optimizar.'
          : `0 / ${u.total} imágenes`;
        fill.style.width = u.total === 0 ? '100%' : '0%';
        break;
      case 'progress': {
        const pct = u.total ? (u.i / u.total) * 100 : 0;
        fill.style.width = pct.toFixed(1) + '%';
        msg.textContent =
          `${u.i} / ${u.total} · convertidas ${u.converted} · ahorrado ${fmtBytes(u.saved_bytes)}`;
        break;
      }
      case 'rewriting':
        msg.textContent = `Actualizando referencias en ${u.notes} notas…`;
        fill.style.width = '100%';
        break;
      case 'done':
        msg.textContent = `Listo: ${u.converted} convertidas, ${u.skipped} omitidas, ${fmtBytes(u.saved_bytes)} ahorrados.`;
        fill.style.width = '100%';
        break;
    }
  }
});
document.addEventListener('click', e => {
  if (!$('vault-settings-wrap').contains(e.target)) closeVaultSettingsMenu();
});
$('btn-collapse-all').addEventListener('click', collapseAll);
$('btn-expand-all').addEventListener('click', expandAll);
$('vault-search-input').addEventListener('input', ()=>{ clearTimeout(searchTimer); searchTimer=setTimeout(renderTree, 140); syncSearchClear(); });
$('vault-search-input').addEventListener('keydown', e=>{ if(e.key==='Escape') toggleSearch(false); });
$('vault-search-clear').addEventListener('click', ()=>{ const inp=$('vault-search-input'); inp.value=''; syncSearchClear(); inp.focus(); renderTree(); });
// Soltar en el hueco vacío bajo el último elemento (o en una bóveda vacía) → mueve a la raíz.
// Clic derecho en el espacio vacío del árbol → menú contextual rápido
// ( los clicks sobre filas ya están cableados en buildTreeDOM )
$('vault-tree').addEventListener('contextmenu', function(e) {
  if (e.target.closest('.tree-row')) return;
  e.preventDefault();
  if (!CAN_WRITE) return;
  var m = $('ctx-menu');
  m.setAttribute('role', 'menu');
  m.innerHTML = '<button data-act="new-note"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm1 16H8v-2h6v2zm0-4H8v-2h6v2zm-3-5V3.5L18.5 9H13z"/></svg>Nueva nota</button><button data-act="new-folder"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2zm6 11h-3v3h-2v-3H8v-2h3v-3h2v3h3v2z"/></svg>Nueva carpeta</button>';
  m.style.display = 'block';
  m.style.left = Math.min(e.clientX, window.innerWidth - 200) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - m.offsetHeight - 10) + 'px';
  var btns = Array.from(m.querySelectorAll('button'));
  btns.forEach(function(b, i) {
    b.setAttribute('role', 'menuitem');
    b.setAttribute('tabindex', i === 0 ? '0' : '-1');
    b.addEventListener('keydown', function(ek) {
      if (ek.key === 'ArrowDown') { ek.preventDefault(); btns[(i + 1) % btns.length].focus(); }
      if (ek.key === 'ArrowUp') { ek.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
      if (ek.key === 'Escape') { ek.preventDefault(); hideCtx(); }
    });
    b.onclick = function() { hideCtx(); if (b.dataset.act === 'new-note') newNote(); else if (b.dataset.act === 'new-folder') newFolder(); };
  });
  setTimeout(function() { if (btns[0]) btns[0].focus(); }, 20);
});
// Clic derecho en el header de la bóveda → mismo menú rápido
(function() {
  var head = document.querySelector('.vault-side-head');
  if (!head) return;
  head.addEventListener('contextmenu', function(e) {
    if (!CAN_WRITE) return;
    e.preventDefault();
    var m = $('ctx-menu');
    m.setAttribute('role', 'menu');
    m.innerHTML = '<button data-act="new-note"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm1 16H8v-2h6v2zm0-4H8v-2h6v2zm-3-5V3.5L18.5 9H13z"/></svg>Nueva nota</button><button data-act="new-folder"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2zm6 11h-3v3h-2v-3H8v-2h3v-3h2v3h3v2z"/></svg>Nueva carpeta</button>';
    m.style.display = 'block';
    m.style.left = Math.min(e.clientX, window.innerWidth - 200) + 'px';
    m.style.top = Math.min(e.clientY, window.innerHeight - m.offsetHeight - 10) + 'px';
    var btns = Array.from(m.querySelectorAll('button'));
    btns.forEach(function(b, i) {
      b.setAttribute('role', 'menuitem');
      b.setAttribute('tabindex', i === 0 ? '0' : '-1');
      b.addEventListener('keydown', function(ek) {
        if (ek.key === 'ArrowDown') { ek.preventDefault(); btns[(i + 1) % btns.length].focus(); }
        if (ek.key === 'ArrowUp') { ek.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
        if (ek.key === 'Escape') { ek.preventDefault(); hideCtx(); }
      });
      b.onclick = function() { hideCtx(); if (b.dataset.act === 'new-note') newNote(); else if (b.dataset.act === 'new-folder') newFolder(); };
    });
    setTimeout(function() { if (btns[0]) btns[0].focus(); }, 20);
  });
})();

$('vault-tree').addEventListener('dragover', e=>{
  if(!dragSrc || e.target!==$('vault-tree')) return;
  e.preventDefault(); e.dataTransfer.dropEffect='move';
  setDropVisual($('vault-tree'), 'into');
});
$('vault-tree').addEventListener('drop', e=>{
  if(!dragSrc || e.target!==$('vault-tree')) return;
  e.preventDefault();
  const src=dragSrc; dragSrc=null; clearDropVisual();
  dropItem(src, '', null, null);
});
// Si el puntero abandona toda la barra lateral durante el arrastre, quita cualquier resaltado.
$('vault-side').addEventListener('dragleave', e=>{
  if(dragSrc && !$('vault-side').contains(e.relatedTarget)) clearDropVisual();
});
$('btn-side-handle').addEventListener('click', e=>{ toggleSidebar(); e.currentTarget.blur(); });
$('vault-side-backdrop').addEventListener('click', ()=>closeSidebarMobile());
function closeSidebarMobile(){
  const v=$('vault');
  if(!v.classList.contains('vault-mobile-open')) return;
  v.classList.remove('vault-mobile-open');
  document.body.classList.remove('vault-side-mobile-open');
  $('btn-side-handle').setAttribute('aria-expanded','false');
  $('btn-side-handle').classList.remove('open');
}
// Sólo hace falta la rama móvil: el handle lateral que la llama ya está
// oculto en escritorio (el toggle de escritorio se quitó al no tener efecto).
function toggleSidebar(){
  const v=$('vault');
  const willOpen=v.classList.toggle('vault-mobile-open');
  document.body.classList.toggle('vault-side-mobile-open', willOpen);
  $('btn-side-handle').setAttribute('aria-expanded',String(willOpen));
  $('btn-side-handle').classList.toggle('open',willOpen);
}
/* Escape cierra el sidebar móvil — coherente con el patrón de modales
   (tecla universal para "volver/salir") */
document.addEventListener('keydown',e=>{
  if(e.key==='Escape' && $('vault').classList.contains('vault-mobile-open')){
    closeSidebarMobile();
  }
});
/* Swipe-to-close en el sidebar móvil: arrastrar hacia la izquierda cierra.
   Solo se activa dentro del propio sidebar (los clicks en .tree-row no se
   ven afectados). El umbral (60 px) es suficiente para no competir con el
   scroll vertical. */
(function setupSidebarSwipe(){
  const side=$('vault-side'); if(!side) return;
  let startX=0,startY=0,active=false,dx=0;
  side.addEventListener('touchstart',e=>{
    if(window.innerWidth>=760) return;
    if(!$('vault').classList.contains('vault-mobile-open')) return;
    const t=e.touches[0]; startX=t.clientX; startY=t.clientY; dx=0; active=true;
  },{passive:true});
  side.addEventListener('touchmove',e=>{
    if(!active) return;
    const t=e.touches[0];
    const ddx=t.clientX-startX, ddy=t.clientY-startY;
    if(Math.abs(ddy)>8) { active=false; return; }       // vertical → no es swipe
    dx=Math.min(0,ddx);                                  // solo izquierda
    if(dx<-2){ side.style.transform='translateX('+dx+'px)'; side.style.transition='none'; }
  },{passive:true});
  const end=()=>{
    if(!active) return; active=false;
    side.style.transition='';
    if(dx<-60) closeSidebarMobile(); else side.style.transform='';
  };
  side.addEventListener('touchend',end);
  side.addEventListener('touchcancel',end);
})();
window.addEventListener('beforeunload', ()=>{ if(dirty) saveNow(); });
document.addEventListener('visibilitychange', ()=>{ if(document.hidden&&dirty) saveNow(); });
function flashSync(){ const d=$('sync-dot'); d.classList.add('visible'); setTimeout(()=>d.classList.remove('visible'),700); }

initEditor();
$('vault-title').addEventListener('click',e=>{
  // Clic en cualquier segmento de la ruta (carpeta o nombre de nota): localizarlo en el
  // árbol (panel izquierdo) — misma mecánica para las dos, sólo cambia qué carpetas expandir.
  const crumb=e.target.closest('.crumb-link,.crumb-note');if(!crumb)return;
  const fp=crumb.dataset.path;if(!fp)return;
  const isNote=crumb.classList.contains('crumb-note');
  const folderParts=isNote?fp.split('/').slice(0,-1):fp.split('/');
  folderParts.forEach((_,i,a)=>expanded.add(a.slice(0,i+1).join('/')));persistExpanded();renderTree();
  setTimeout(()=>{const row=document.querySelector('.tree-row[data-path="'+cssEsc(fp)+'"]');if(!row)return;row.scrollIntoView({behavior:'smooth',block:'center'});row.classList.remove('flash-locate');void row.offsetWidth;row.classList.add('flash-locate');},60);
});
(async ()=>{
  await loadTree(); await restoreTabsState();
  const params=new URLSearchParams(location.search);
  const openParam=params.get('open');
  // Deep-link desde fuera del vault (p.ej. "Abrir esta nota" en el modal de
  // Ajustes de otra página): /?open=<ruta> abre la nota y limpia la URL.
  if(openParam){
    await openInNewTab(openParam);
    history.replaceState(null, '', location.pathname);
  }
})();

// Rastreador de eventos de puntero: usado por el aislador de foco del editor
// para distinguir "el usuario clicó fuera" (permitido) de "el teclado movió el foco" (revertir).
let lastPointerAt = 0;
['mousedown','touchstart','pointerdown'].forEach(ev =>
  document.addEventListener(ev, ()=>{ lastPointerAt = performance.now(); }, true));

// Trap global de Backspace/Delete: evita la navegación atrás del navegador cuando el foco
// no está en ningún elemento editable. Con CM6 enfocado (isContentEditable=true) no se llama
// preventDefault para no bloquear el evento beforeinput del que depende el borrado de texto.
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Backspace' && e.key !== 'Delete') return;
  if (e.ctrlKey || e.metaKey) return; // Ctrl+Backspace = borrar palabra (válido en editor)
  const t = document.activeElement;
  const inEditable = t && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
  if (!inEditable) {
    e.preventDefault();
    e.stopPropagation(); // doble seguro frente a navegadores que aplican el back antes del default
    if (ED && current) { try { ED.view.focus(); } catch(_) {} }
  }
}, true);

// Typing sink: si el usuario pulsa una tecla de escritura con el foco fuera del editor
// (p.ej. tras hacer clic en el árbol de notas), redirigir el foco al editor al instante.
// El beforeinput se disparará sobre el editor y CodeMirror lo procesará con normalidad.
document.addEventListener('keydown', function(e) {
  if (!ED || !current) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key.length !== 1) return; // solo caracteres imprimibles (letras, números, símbolos)
  const t = document.activeElement;
  if (!t || t.isContentEditable) return; // ya está en el editor
  if (['INPUT','TEXTAREA','SELECT'].includes(t.tagName)) return; // campo legítimo
  if (t.closest('.modal-back, #ctx-menu')) return;
  if (!t.closest('#vault')) return; // fuera de la app
  // Redirigir foco: el beforeinput se disparará sobre el editor
  try { ED.view.focus(); } catch(_) {}
}, true);

// Fix: clicking in bottom padding → cursor to end (always an empty line due to trailing-\n)
(function() {
  if (!ED || !ED.view) return;
  ED.view.scrollDOM.addEventListener('mousedown', function(e) {
    if (e.button !== 0) return;
    if (e.target.closest('a, img, button, input, select, .cm-content')) return;
    if (e.target !== ED.view.scrollDOM) return;
    e.preventDefault();
    ED.view.dispatch({ selection: { anchor: ED.view.state.doc.length }, scrollIntoView: false });
    ED.view.focus();
  });
})();

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', function() {
    if (!ED || !ED.view) return;
    setTimeout(function() {
      try {
        ED.view.dispatch({ selection: ED.view.state.selection, scrollIntoView: true });
      } catch(e) {}
    }, 80);
  });
}
