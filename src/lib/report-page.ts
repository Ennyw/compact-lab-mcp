import type { CircuitStats, CircuitStatsResult } from "./stats.js";

/** One circuit as the report page needs it. */
export interface ReportCircuit {
  name: string;
  signature: string;
  k: number | null;
  rows: number | null;
  /** Why there is no box to draw, when there isn't one. */
  note?: string;
}

export interface CircuitRoom {
  /** Rows the proof has space for: 2^k. */
  capacity: number;
  /** Share of that space the circuit uses, 0 to 1. */
  used: number;
  /** Fewest rows to cut before k could drop by one, or null when rows are not what sets k. */
  cutToHalve: number | null;
}

/**
 * A proof covers 2^k rows whether or not the circuit fills them. Being just over
 * half full means a small cut could halve the proving work. A circuit at or
 * under half full is held at its k by something other than its rows (such as the
 * hash lookup tables), so there trimming rows alone is not promised to help.
 */
export function roomInCircuit(k: number, rows: number): CircuitRoom {
  const capacity = 2 ** k;
  const half = capacity / 2;
  return { capacity, used: rows / capacity, cutToHalve: rows > half ? rows - half : null };
}

export function toReportCircuit(circuit: CircuitStats): ReportCircuit {
  const signature = `(${circuit.arguments.map((arg) => `${arg.name}: ${arg.type}`).join(", ")})`;
  const measured = circuit.k !== undefined && circuit.rows !== undefined;
  return {
    name: circuit.name,
    signature,
    k: measured ? circuit.k! : null,
    rows: measured ? circuit.rows! : null,
    ...(measured ? {} : { note: circuit.pure || !circuit.proof ? "makes no proof, so it costs nothing to prove" : "not measured" }),
  };
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** JSON that can sit inside a <script> whatever a circuit or folder is called. */
const embed = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** A single self-contained page: no libraries and nothing loaded from the network. */
export function renderReportPage(name: string, stats: Pick<CircuitStatsResult, "circuits" | "compiler">): string {
  const circuits = stats.circuits.map(toReportCircuit);
  const compiler = stats.compiler.version ? `Compact ${stats.compiler.version}` : "an unknown compiler version";
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(name)}: what each proof costs</title>
<style>${CSS}</style>
<header>
  <p>${escapeHtml(name)}, built with ${escapeHtml(compiler)}</p>
  <h1 id="headline"></h1>
</header>
<main>
  <div id="shelf" role="group" aria-label="Circuits, each drawn as a box the size of its proof"></div>
  <section id="detail" aria-live="polite"></section>
  <p id="free"></p>
</main>
<footer>
  <p>A proof always covers a power of two rows (2<sup>k</sup>), full or not. The volume of each box is that size, and the liquid is the rows the circuit really uses. Each step up in k roughly doubles the work of making the proof.</p>
  <p>Made with compact-lab-mcp. Proving time also depends on the machine, so treat this as a comparison, not a stopwatch.</p>
</footer>
<script>const CIRCUITS=${embed(circuits)};${CLIENT}</script>
</html>
`;
}

const CSS = `
:root{color-scheme:dark;--bg:#0c0f1a;--ink:#f1f0ea;--soft:#a3a8bb;--line:#2a3045;--water:#33d6b5;--warn:#ffb454}
*{box-sizing:border-box}
body{margin:0 auto;max-width:1160px;padding:44px 28px;background:var(--bg);color:var(--ink);font:17px/1.55 ui-sans-serif,system-ui,"Segoe UI",sans-serif}
header p{margin:0;color:var(--soft)}
h1{margin:6px 0 0;max-width:24ch;font-size:clamp(30px,4.6vw,52px);line-height:1.08;letter-spacing:-.03em;text-wrap:balance}
h1 em{font-style:normal;color:var(--water)}h1 em.warn{color:var(--warn)}
#shelf{display:flex;align-items:flex-end;gap:10px;margin:18px 0 0;border-bottom:1px solid var(--line);overflow-x:auto}
.box{flex:1 0 auto;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;background:none;border:0;color:inherit;font:inherit;cursor:pointer;padding:12px 8px 14px;border-radius:14px 14px 0 0}
.box:hover{background:#ffffff08}.box[aria-pressed=true]{background:#ffffff10;box-shadow:inset 0 -3px var(--water)}
.box[aria-pressed=true].warn{box-shadow:inset 0 -3px var(--warn)}
:focus-visible{outline:2px solid var(--water);outline-offset:-2px}
.box svg{display:block;overflow:visible}
.box b{margin-top:12px;font-size:16px}.box span{color:var(--soft);font-size:14px}
.edge{stroke:#c9d3f5;stroke-opacity:.55;stroke-width:1.2;fill:none;stroke-linejoin:round}
.back{stroke-opacity:.2}.half{stroke:#fff;stroke-opacity:.35;stroke-dasharray:4 4;fill:none}
.w1{fill:var(--water);opacity:.92}.w2{fill:var(--water);opacity:.55}.w3{fill:var(--water);opacity:.74}
.warn .w1,.warn .w2,.warn .w3{fill:var(--warn)}
.glass{fill:#c9d3f5;opacity:.05}
#detail{display:grid;grid-template-columns:1.15fr 1fr;gap:20px 56px;margin:28px 0 0;min-height:190px}
#detail h2{margin:0;font-size:26px;letter-spacing:-.015em;overflow-wrap:anywhere}
#detail h2 small{font-size:16px;font-weight:400;color:var(--soft);letter-spacing:0}
#detail p{margin:8px 0 0;max-width:52ch}
#detail strong{color:var(--water)}#detail.warn strong{color:var(--warn)}
label{display:block;font-weight:600}
input{width:100%;margin:14px 0 6px;accent-color:var(--water)}.warn input{accent-color:var(--warn)}
output{color:var(--soft);font-variant-numeric:tabular-nums}
#free{color:var(--soft);margin:26px 0 0}
footer{margin-top:34px;padding-top:20px;border-top:1px solid var(--line);color:var(--soft);font-size:15px}footer p{margin:0 0 8px;max-width:78ch}
@media(max-width:760px){body{padding:26px 16px}#detail{grid-template-columns:1fr}}
`;

// Kept as plain text: it runs in the browser, not in Node.
const CLIENT = String.raw`
(function(){
var $=function(id){return document.getElementById(id)};
var fmt=new Intl.NumberFormat("en-US");
var drawn=CIRCUITS.filter(function(c){return c.k!=null}).sort(function(a,b){return b.k-a.k||b.rows-a.rows});
var top=drawn.length?Math.pow(2,drawn[0].k):1;
var sel=0;
function room(k,rows){var cap=Math.pow(2,k);return{cap:cap,used:rows/cap,cut:rows>cap/2?rows-cap/2:null}}
// Close enough to the halfway mark that a small cut is worth trying.
function near(k,rows){var r=room(k,rows);return r.cut!=null&&r.used<=.6}
function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}
function pts(a){return a.map(function(p){return p[0].toFixed(1)+","+p[1].toFixed(1)}).join(" ")}
// A cube seen from above one corner, filled to "used". Its volume, not its height, is the proof's size.
function cube(k,rows,max){
  var s=Math.max(12,max*Math.cbrt(Math.pow(2,k)/top)),x=s*.866,y=s*.5,r=room(k,rows),u=Math.min(1,r.used);
  var at=function(h){var t=2*y+s-s*h;return{f:[x,t],l:[0,t-y],r:[2*x,t-y],b:[x,t-2*y]}};
  var lo=at(0),hi=at(1),w=at(u),m=at(.5);
  return '<svg width="'+(2*x).toFixed(0)+'" height="'+(2*y+s).toFixed(0)+'" viewBox="0 0 '+(2*x).toFixed(1)+' '+(2*y+s).toFixed(1)+'" aria-hidden="true">'+
    '<path class="edge back" d="M'+lo.l+'L'+lo.b+'L'+lo.r+'M'+lo.b+'L'+hi.b+'"/>'+
    '<polygon class="w3" points="'+pts([lo.l,lo.f,w.f,w.l])+'"/><polygon class="w2" points="'+pts([lo.f,lo.r,w.r,w.f])+'"/><polygon class="w1" points="'+pts([w.l,w.f,w.r,w.b])+'"/>'+
    '<polygon class="glass" points="'+pts([hi.l,hi.f,hi.r,lo.r,lo.f,lo.l])+'"/>'+
    '<path class="half" d="M'+m.l+'L'+m.f+'L'+m.r+'"/>'+
    '<path class="edge" d="M'+hi.l+'L'+hi.f+'L'+hi.r+'L'+hi.b+'ZM'+hi.l+'L'+lo.l+'L'+lo.f+'L'+lo.r+'L'+hi.r+'M'+hi.f+'L'+lo.f+'"/></svg>';
}
// As big as fits with every box in view, but never so small that they stop being readable (then the row scrolls).
function size(){var w=$("shelf").clientWidth-drawn.length*28,sum=drawn.reduce(function(a,c){return a+Math.max(44/230,Math.cbrt(Math.pow(2,c.k)/top))},0);return Math.min(230,Math.max(84,w/sum/1.75))}
function shelf(){
  $("shelf").innerHTML=drawn.map(function(c,i){return '<button class="box '+(near(c.k,c.rows)?"warn":"")+'" data-i="'+i+'" aria-pressed="'+(i===sel)+'">'+cube(c.k,c.rows,size())+'<b>'+esc(c.name)+'</b><span>k='+c.k+', '+Math.round(room(c.k,c.rows).used*100)+'% full</span></button>'}).join("");
  Array.prototype.forEach.call(document.querySelectorAll(".box"),function(b){b.onclick=function(){sel=+b.dataset.i;shelf();detail();document.querySelectorAll(".box")[sel].focus({preventScroll:true})}});
}
function detail(){
  var c=drawn[sel],r=room(c.k,c.rows),d=$("detail"),t;
  d.className=near(c.k,c.rows)?"warn":"";
  if(r.cut==null)t='It uses '+fmt.format(c.rows)+' of '+fmt.format(r.cap)+' rows. That would fit in a box half this size, so rows aren\'t what sets it: something with a fixed cost, such as the tables hashing needs, is holding k at '+c.k+'. Trimming rows alone may not help.';
  else t='It uses '+fmt.format(c.rows)+' of '+fmt.format(r.cap)+' rows. Cut <strong>at least '+fmt.format(r.cut)+' rows</strong> ('+Math.ceil(r.cut/c.rows*100)+'%) and it could drop to k='+(c.k-1)+', about half the proving work.';
  t+='</p><p>'+(r.cap>c.rows?'Up to '+fmt.format(r.cap-c.rows)+' rows are paid for and unused. A few may be reserved by the proof system.':'');
  d.innerHTML='<div><h2>'+esc(c.name)+' <small>'+esc(c.signature)+'</small></h2><p>'+t+'</p></div><div><label for="what">What if it had a different number of rows?</label><input id="what" type="range" min="0" max="1000" value="500"><output id="says" for="what"></output></div>';
  // The slider runs from a quarter to four times the rows, evenly in doublings.
  $("what").oninput=function(e){
    var rows=Math.max(1,Math.round(c.rows*Math.pow(4,(e.target.value-500)/500))),need=Math.ceil(Math.log2(rows));
    // Below the measured row count, k only falls if rows were what set it.
    var k=rows<=c.rows?(r.cut==null?c.k:Math.min(c.k,need)):Math.max(c.k,need);
    var box=document.querySelectorAll(".box")[sel];
    box.querySelector("svg").outerHTML=cube(k,rows,size());
    var times=Math.pow(2,k-c.k);
    $("says").textContent=fmt.format(rows)+" rows: k="+k+(times===1?", same size of proof":times>1?", about "+times+" times the proving work":", about 1/"+(1/times)+" of the proving work");
  };
  $("says").textContent=fmt.format(c.rows)+" rows: k="+c.k+", as it is now";
}
function headline(){
  var h=$("headline"),all=drawn.reduce(function(a,c){return a+Math.pow(2,c.k)},0);
  // Only shout about a saving you'd notice: at least a twentieth of the whole contract.
  var tip=drawn.filter(function(c){return near(c.k,c.rows)&&Math.pow(2,c.k)/2>=all*.05}).sort(function(a,b){return room(a.k,a.rows).cut/a.rows-room(b.k,b.rows).cut/b.rows})[0];
  if(!drawn.length){h.textContent="No circuit here has a measured proof.";return}
  if(tip){sel=drawn.indexOf(tip);h.innerHTML=esc(tip.name)+' is <em class="warn">'+Math.ceil(room(tip.k,tip.rows).cut/tip.rows*100)+'% of its rows</em> away from a proof half the size.';return}
  h.innerHTML=drawn.length===1?esc(drawn[0].name)+' is the only proof here.':esc(drawn[0].name)+' is <em>'+Math.round(top/all*100)+'%</em> of what this contract has to prove.';
}
headline();if(drawn.length){shelf();detail();addEventListener("resize",shelf)}
var rest=CIRCUITS.filter(function(c){return c.k==null});
if(rest.length)$("free").innerHTML="Not drawn: "+rest.map(function(c){return "<b>"+esc(c.name)+"</b> ("+esc(c.note)+")"}).join(", ")+".";
})();`;
