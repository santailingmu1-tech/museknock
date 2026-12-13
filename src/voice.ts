import type { Handler } from 'hono'
import { inbox, type WorkerEnv } from './webhook.ts'

// Voice queue for the standalone Safari player (design:
// 2026-12-13_Safariプレイヤー設計.md). The VM posts synthesized MP3s here;
// the player page polls the queue and plays them with a single <audio>
// element. A new turn supersedes every unplayed item from older turns.

const turnKeyPattern = /^[!-~]{1,128}$/

const cleanTitle = (raw: string | undefined): string | null => {
  if (!raw) return null
  let value = raw
  try {
    value = decodeURIComponent(raw)
  } catch {
    // Keep the raw header value if it is not valid percent-encoding.
  }
  value = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128)
  return value || null
}

export const voicePostItem: Handler<WorkerEnv> = async (c) => {
  const media = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() ?? ''
  if (media !== 'audio/mpeg' && media !== 'audio/mp3') {
    return c.text('Expected an MP3 (audio/mpeg)', 415)
  }
  const turnKey = c.req.header('X-Voice-Turn')
  if (turnKey !== undefined && !turnKeyPattern.test(turnKey)) {
    return c.text('Invalid X-Voice-Turn', 400)
  }
  const body = await c.req.arrayBuffer()
  if (!body.byteLength) return c.text('Empty audio', 400)
  const title = cleanTitle(c.req.header('X-Voice-Title'))
  const result = await inbox(c.env).voiceAddItem(turnKey ?? null, title, body)
  return c.json(result, 202)
}

export const voiceGetQueue: Handler<WorkerEnv> = async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.json(await inbox(c.env).voiceQueue())
}

export const voiceGetAudio: Handler<WorkerEnv> = async (c) => {
  const raw = c.req.param('id') ?? ''
  if (!/^[0-9]{1,18}$/.test(raw)) return c.text('Invalid id', 400)
  const data = await inbox(c.env).voiceAudio(Number(raw))
  if (!data) return c.text('Not found', 404)
  c.header('Content-Type', 'audio/mpeg')
  c.header('Cache-Control', 'no-store')
  return c.body(data)
}

export const voicePostAck: Handler<WorkerEnv> = async (c) => {
  const data = (await c.req.json().catch(() => null)) as { id?: unknown } | null
  if (!data || typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id < 1) {
    return c.text('Invalid id', 400)
  }
  await inbox(c.env).voiceAck(data.id)
  return c.body(null, 204)
}

// The player page itself: a single self-contained HTML file. No external
// assets, no framework, no text content beyond the playback state and one
// play/stop button (plus a token form shown only before first setup).
export const playerHtml = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Tete Player</title>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#111;color:#eee;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100dvh;gap:28px}
#st{font-size:17px;color:#bbb}
#btn{width:128px;height:128px;border-radius:50%;border:0;background:#2b6cb0;color:#fff;font-size:20px}
#btn.on{background:#c53030}
#tk{display:none;flex-direction:column;gap:10px;align-items:center}
#tk input{font-size:16px;padding:10px;border-radius:8px;border:1px solid #555;background:#222;color:#eee}
#tk button{font-size:16px;padding:8px 22px;border-radius:8px;border:0;background:#444;color:#eee}
</style>
</head>
<body>
<div id="st">停止中</div>
<button id="btn" type="button">▶ 再生</button>
<div id="tk"><input id="tin" type="password" placeholder="トークン" autocomplete="off"><button id="tbtn" type="button">保存</button></div>
<audio id="a" playsinline preload="auto"></audio>
<script>
'use strict';
var a=document.getElementById('a'),st=document.getElementById('st'),btn=document.getElementById('btn'),tk=document.getElementById('tk'),tin=document.getElementById('tin');
var token=sessionStorage.getItem('vt')||'';
var mh=location.hash.match(/t=([^&]+)/);
if(mh){token=decodeURIComponent(mh[1]);sessionStorage.setItem('vt',token);history.replaceState(null,'',location.pathname);}
var mode='stopped',turn=-1,queue=[],playingId=null,objUrl=null,busy=false,blocked=false,blockedItem=null,gen=0,aborter=null;
var SILENT='data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYyLjEyLjEwMgAAAAAAAAAAAAAA/+M4wAAAAAAAAAAAAEluZm8AAAAPAAAABAAAAfgAkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKStra2tra2tra2tra2tra2tra2tra2tra2ttvb29vb29vb29vb29vb29vb29vb29vb29v/////////////////////////////////AAAAAExhdmM2Mi4yOAAAAAAAAAAAAAAAACQDoAAAAAAAAAH4QRp/kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+MYxAAAAANIAAAAAExBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxDsAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxHYAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV/+MYxLEAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV';
function H(){return {Authorization:'Bearer '+token};}
function msState(){if('mediaSession' in navigator){try{navigator.mediaSession.playbackState=playingId?'playing':(mode==='playing'?'paused':'none');}catch(e){}}}
function ui(){st.textContent=blocked?'タップで再開':(mode==='stopped'?'停止中':(playingId?'再生中':'待機中'));btn.textContent=blocked?'▶ 再開':(mode==='stopped'?'▶ 再生':'⏸ 停止');btn.className=(mode==='stopped'||blocked)?'':'on';msState();}
if(!token){tk.style.display='flex';}
document.getElementById('tbtn').addEventListener('click',function(){var v=tin.value.trim();if(!v)return;token=v;sessionStorage.setItem('vt',token);tk.style.display='none';poll();});
function stopCurrent(){
  gen++;blocked=false;blockedItem=null;
  if(aborter){try{aborter.abort();}catch(e){}aborter=null;}
  if(playingId!==null){try{a.pause();}catch(e){}a.removeAttribute('src');try{a.load();}catch(e){}playingId=null;}
  if(objUrl){URL.revokeObjectURL(objUrl);objUrl=null;}
}
function ack(id){fetch('/v1/voice/ack',{method:'POST',headers:Object.assign(H(),{'Content-Type':'application/json'}),body:JSON.stringify({id:id}),cache:'no-store'}).catch(function(){});}
function setMeta(it){if('mediaSession' in navigator){try{navigator.mediaSession.metadata=new MediaMetadata({title:it.title||'てての声',artist:'てて',album:'Tete Player'});}catch(e){}}}
function pump(){
  if(mode!=='playing'||busy||blocked||playingId!==null||!queue.length){ui();return;}
  busy=true;
  var it=queue.shift(),g=gen,ctl=('AbortController' in window)?new AbortController():null;
  aborter=ctl;
  var stage='fetch';
  fetch('/v1/voice/items/'+it.id,{headers:H(),cache:'no-store',signal:ctl?ctl.signal:undefined}).then(function(r){
    if(!r.ok)throw new Error('fetch');
    return r.blob();
  }).then(function(b){
    if(g!==gen||mode!=='playing')return;
    objUrl=URL.createObjectURL(b);
    a.src=objUrl;playingId=it.id;
    stage='play';
    return a.play().then(function(){setMeta(it);});
  }).then(function(){
    busy=false;if(aborter===ctl)aborter=null;ui();
  }).catch(function(){
    busy=false;if(aborter===ctl)aborter=null;
    if(g!==gen)return;
    if(playingId===it.id)playingId=null;
    if(stage==='play'&&mode==='playing'){blocked=true;blockedItem=it;}
    else if(mode==='playing'){ack(it.id);pump();}
    ui();
  });
}
function poll(){
  if(!token)return;
  fetch('/v1/voice/queue',{headers:H(),cache:'no-store'}).then(function(r){
    if(!r.ok)throw new Error('queue');
    return r.json();
  }).then(function(d){
    if(d.turn!==turn){
      turn=d.turn;queue=d.items.slice();stopCurrent();
    }else{
      var known={};queue.forEach(function(i){known[i.id]=1;});if(playingId)known[playingId]=1;
      d.items.forEach(function(i){if(!known[i.id])queue.push(i);});
      queue.sort(function(x,y){return x.seq-y.seq;});
    }
    pump();
  }).catch(function(){});
}
function start(){
  mode='playing';blocked=false;turn=-1;
  // Unlock the audio element inside the user gesture (iOS autoplay policy):
  // play a short silent clip on the same element before any async work.
  try{a.src=SILENT;var p=a.play();if(p&&p.catch)p.catch(function(){});}catch(e){}
  poll();ui();
}
function stopAll(){mode='stopped';blocked=false;stopCurrent();queue=[];ui();}
btn.addEventListener('click',function(){
  if(blocked){
    blocked=false;
    if(blockedItem&&objUrl){var it=blockedItem;blockedItem=null;playingId=it.id;var p=a.play();if(p&&p.catch)p.catch(function(){blocked=true;blockedItem=it;playingId=null;ui();});setMeta(it);}
    else{blockedItem=null;pump();}
    ui();
  }
  else if(mode==='stopped')start();
  else stopAll();
});
a.addEventListener('ended',function(){if(a.src&&a.src.indexOf('data:')===0)return;var id=playingId;playingId=null;if(objUrl){URL.revokeObjectURL(objUrl);objUrl=null;}if(id)ack(id);ui();pump();});
a.addEventListener('error',function(){if(playingId!==null){var id=playingId;playingId=null;ack(id);ui();pump();}});
a.addEventListener('pause',function(){ui();});
a.addEventListener('play',function(){ui();});
if('mediaSession' in navigator){try{navigator.mediaSession.setActionHandler('play',function(){start();});navigator.mediaSession.setActionHandler('pause',function(){stopAll();});}catch(e){}}
setInterval(function(){if(mode==='playing'&&!blocked)poll();},1500);
document.addEventListener('visibilitychange',function(){if(!document.hidden&&mode==='playing')poll();});
window.addEventListener('pageshow',function(){if(mode==='playing')poll();});
window.addEventListener('focus',function(){if(mode==='playing')poll();});
ui();
</script>
</body>
</html>
`

export const voicePlayerPage: Handler<WorkerEnv> = async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.html(playerHtml)
}
