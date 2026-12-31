import type { SimulatorEvent } from "@rwmod/schema";
import { decodeSimulatorValue } from "./simulator-trace.js";

type Data = Record<string, unknown>;
interface Point { id: string; name: string; team: number; x: number; y: number; hp: number; max: number; shield: number; dead: boolean }
type Frame = { epoch: number; tick: number; events: SimulatorEvent[] };
type Side = { metadata: Data; frames: Map<string, Frame> };

function tracks(side: Side, keys: string[]) {
  const live = new Map<string, Point>();
  const samples = new Map<string, { units: Point[]; events: string[] }>();
  const selected = new Set(keys);
  const { leftId, rightId } = side.metadata;
  let epoch = -1, count = 0;
  for (const [key, frame] of side.frames) {
    if (epoch !== frame.epoch) live.clear();
    epoch = frame.epoch;
    const events: string[] = [];
    for (const event of frame.events) {
      if (event.eventType !== "state.delta") {
        if (events.length < 5) events.push(event.eventType + (event.actor ? "  #" + event.actor.id : ""));
        continue;
      }
      const fields = (event.payload as Data)["changes"] as { path: string; after: unknown }[];
      for (const { path, after } of fields) {
        const match = /^\/units\/(\d+)(?:\/([^/]+))?$/u.exec(path);
        if (!match) continue;
        const id = match[1]!, field = match[2];
        if (leftId && id !== leftId && id !== rightId) continue;
        if (!field && !after) {
          const unit = live.get(id);
          if (unit && leftId) unit.dead = true;
          else live.delete(id);
          continue;
        }
        if (!live.has(id)) live.set(id, { id, name: "#" + id, team: -1, x: NaN, y: NaN, hp: NaN, max: NaN, shield: 0, dead: false });
        const unit = live.get(id)!;
        for (const [name, value] of Object.entries(field ? { [field]: after } : after as Data)) {
          if (name === "type" && typeof value === "string") unit.name = value;
          if (name === "teamId" && typeof value === "number") unit.team = value;
          if ((name === "dead" || name === "destroyed") && value === true) unit.dead = true;
          const prop = ({ xBits: "x", yBits: "y", healthBits: "hp", maxHealthBits: "max", shieldBits: "shield" } as const);
          if (!Object.hasOwn(prop, name)) continue;
          const n = decodeSimulatorValue("/units/" + id + "/" + name, value);
          if (typeof n === "number") unit[prop[name as keyof typeof prop]] = n;
        }
      }
    }
    if (!selected.has(key)) continue;
    const units = [...live.values()].filter(u => Number.isFinite(u.x) && Number.isFinite(u.y))
      .sort((a,b) => leftId ? Number(b.id === leftId) - Number(a.id === leftId) : a.team - b.team);
    count += units.length;
    if (count > 200000) throw new Error("回放画面超过 20 万个单位采样，请缩小 Tick 范围");
    samples.set(key, { units: units.map(u => ({ ...u })), events });
  }
  return keys.map(k => samples.get(k) ?? null);
}

export function replayHtml(keys: string[], sides: Side[], first: { epoch: number; tick: number } | null) {
  if (!keys.length) throw new Error("选定范围没有可回放的帧");
  const data = {
    keys, first: first ? keys.indexOf(first.epoch + "/" + first.tick) : -1,
    sides: sides.map(side => ({ frames: tracks(side, keys), seed: side.metadata["seed"], map: side.metadata["map"],
      swapped: side.metadata["swapped"], left: side.metadata["leftId"], end: side.metadata["endTick"] })),
  };
  const json = JSON.stringify(data).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>RWMod · 战斗回放</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#10161e;color:#e7edf6;font:15px/1.5 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:1250px;margin:0 auto;padding:30px 4vw}header,nav,.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.row{justify-content:space-between}h1{font-size:26px;margin:0}h2{font-size:16px;margin:0}small,#map,footer{color:#a3b3c6}
#map{margin:8px 0 22px;overflow-wrap:anywhere}#views{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(395px,100%),1fr));gap:18px}
section,nav{padding:18px;background:#192330;border:1px solid #304153;border-radius:12px}canvas{width:100%;display:block;margin:14px 0;background:#101a24;border-radius:8px}
#time{font:600 21px ui-monospace,monospace;color:#ffd589}nav{margin:18px 0}input{width:100%;accent-color:#68dbc9;cursor:pointer}
button,select{font:inherit;color:inherit;background:#293a4d;border:1px solid #405268;padding:7px 13px;border-radius:7px;cursor:pointer}button:hover{background:#3a5066}
#play{background:#67d9c6;color:#10202a;border-color:#67d9c6;min-width:80px}button:disabled{opacity:.4;cursor:default}
#jump{margin-left:auto;color:#ffd589}#status{font-variant-numeric:tabular-nums}.bar{height:5px;border-radius:3px;background:#324356;margin:6px 0 12px;overflow:hidden}
.bar i{display:block;height:100%;background:currentColor}.events{color:#bbccde;font:13px/1.6 monospace;min-height:43px;overflow-wrap:anywhere}
footer{font-size:13px}b{font-weight:600}.tag{color:#74d9ca;font-size:13px;letter-spacing:2px}
</style></head><body><main>
<div class="tag">RWMOD　/　战斗回放</div><header><h1 id="title"></h1><span id="time"></span></header>
<div id="map"></div><div id="views"></div>
<nav><input id="range" type="range" min="0" value="0" aria-label="记录时间轴">
<button id="play">播放</button><button id="prev">上一帧</button><button id="next">下一帧</button>
<select id="rate" aria-label="播放速度"><option value="5">5 帧/秒</option><option selected value="20">20 帧/秒</option><option value="60">60 帧/秒</option></select>
<small id="status"></small><button id="jump">首个差异</button></nav>
<footer>按引擎记录的世界坐标和状态增量绘制，圆点表示单位位置，横线表示生命比例。对战仅展示双方初始单位，场景只显示有坐标记录的单位。未采样时刻不插值。左右箭头逐帧，空格播放或暂停。</footer>
</main><script>
const data=${json};
const $=id=>document.getElementById(id), range=$('range'), end=data.keys.length-1;
range.max=end;
function el(p,t,s,c){const e=document.createElement(t);if(s!=null)e.textContent=s;if(c)e.className=c;p.append(e);return e}
let x0=Infinity,x1=-Infinity,y0=Infinity,y1=-Infinity;
for(const side of data.sides) for(const f of side.frames)for(const u of f?.units||[]){
 x0=Math.min(x0,u.x);x1=Math.max(x1,u.x);y0=Math.min(y0,u.y);y1=Math.max(y1,u.y);
}
const scale=Math.min(450/Math.max(x1-x0,120),190/Math.max(y1-y0,70));
const views=data.sides.map((s,i)=>{
 const card=el($('views'),'section'), row=el(card,'div',null,'row');
 el(row,'h2',(i?'B':'A')+'　'+(s.swapped?'交换站位':s.left?'初始站位':'场景记录'));
 el(row,'small','种子 '+(s.seed??'—'));
 const canvas=el(card,'canvas');canvas.width=1200;canvas.height=540;
 const ctx=canvas.getContext('2d');ctx.scale(2,2);
 return {s,ctx,info:el(card,'div'),events:el(card,'div',null,'events')};
});
$('map').textContent=[...new Set(data.sides.map(s=>s.map||'未记录地图'))].join('　/　');
$('title').textContent=views.length===2?'双局对照':'单局回看';
$('jump').hidden=views.length===1;$('jump').disabled=data.first<0;
$('jump').textContent=data.first<0?'范围内未发现差异':'首个差异 · Tick '+data.keys[data.first].split('/')[1];
function show(n){
 n=Math.min(end,Math.max(0,n));range.value=n;
 const [epoch,tick]=data.keys[n].split('/');
 $('time').textContent='Epoch '+epoch+'　Tick '+tick;$('status').textContent=(n+1)+' / '+(end+1);
 $('prev').disabled=n===0;$('next').disabled=n===end;
 for(const {s,ctx,info,events} of views){
  info.replaceChildren();ctx.clearRect(0,0,600,270);
  ctx.strokeStyle='#213343';ctx.lineWidth=1;ctx.beginPath();
  for(let i=0;i<600;i+=30){ctx.moveTo(i,0);ctx.lineTo(i,270);ctx.moveTo(0,i);ctx.lineTo(600,i)}ctx.stroke();
  const f=s.frames[n];events.textContent=f?f.events.join('  ·  '):'该局此帧无记录';
  if(!f||!f.units.length){ctx.fillStyle='#96a8bc';ctx.font='16px sans-serif';ctx.fillText(!f?'无对应帧':'此帧无可定位单位',235,135);continue}
  for(const [i,u] of f.units.entries()){
   const color=(s.left?u.id===s.left:u.team===0)?'#60d9cc':'#ff947c';
   const x=300+(u.x-(x0+x1)/2)*scale,y=135+(u.y-(y0+y1)/2)*scale;
   ctx.fillStyle=ctx.strokeStyle=color;ctx.lineWidth=3;ctx.beginPath();
   if(u.dead){ctx.moveTo(x-7,y-7);ctx.lineTo(x+7,y+7);ctx.moveTo(x+7,y-7);ctx.lineTo(x-7,y+7);ctx.stroke()}
   else{ctx.arc(x,y,9,0,Math.PI*2);ctx.fill()}
   if(i>=8)continue;
   ctx.font='bold 15px sans-serif';ctx.textAlign='center';ctx.fillText('#'+u.id,x,y-18);ctx.textAlign='left';
   const row=el(info,'div',null,'row');el(row,'b',u.name+'  #'+u.id).style.color=color;
   el(row,'span',u.dead?'已移除':(u.hp==null?'生命未知':Math.round(u.hp)+' / '+(u.max??'—'))+(u.shield?'　护盾 '+Math.round(u.shield):''));
   const bar=el(el(info,'div',null,'bar'),'i');bar.style.color=color;bar.style.width=(u.dead||!u.max?0:Math.max(0,Math.min(100,u.hp/u.max*100)))+'%';
  }
 }
}
let timer;
function stop(){clearInterval(timer);timer=null;$('play').textContent='播放'}
function play(){if(timer){stop();return}if(+range.value===end)show(0);$('play').textContent='暂停';
 timer=setInterval(()=>{show(+range.value+1);if(+range.value===end)stop()},1000/+$('rate').value)}
function seek(n){stop();show(n)}
range.oninput=()=>seek(+range.value);$('prev').onclick=()=>seek(+range.value-1);$('next').onclick=()=>seek(+range.value+1);
$('jump').onclick=()=>seek(data.first);$('play').onclick=play;$('rate').onchange=()=>{if(timer){stop();play()}};
document.onkeydown=e=>{if(/INPUT|SELECT|BUTTON/.test(e.target.tagName))return;if(e.key===' '){e.preventDefault();play()}
 if(e.key==='ArrowRight')seek(+range.value+1);if(e.key==='ArrowLeft')seek(+range.value-1)};
show(0);
</script></body></html>`;
}
