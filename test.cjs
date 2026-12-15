const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const test = require("node:test");
const video = "https://www.youtube.com/watch?v=abc1234XYZ_";
const book = "11111111-2222-3333-4444-555555555555";
function load(folder) {
  const event = {addListener(){}};
  const calls = [];
  const ctx = vm.createContext({console,URL,URLSearchParams,AbortSignal,setTimeout,clearTimeout,
    chrome:{tabs:{onUpdated:event,query:async()=>[{id:1,url:video}],create:async x=>calls.push(x)},
      alarms:{onAlarm:event},runtime:{onStartup:event,onInstalled:event,onMessage:event},
      scripting:{executeScript:async ({args:[req]})=>[{result:{ok:true,value:req.action==="info"
        ? {title:"Lecture",captions:["https://www.youtube.com/api/timedtext"]}
        : [{tStartMs:62000,segs:[{utf8:"Lecture text"}]}]}}]}},
    fetch:async (url, opts)=>{
      assert.equal(url.origin,"https://notebook.google.com");
      const method=url.searchParams.get("rpcids");
      if(!method)return {ok:true,text:async()=>'{"SNlM0e":"fixture","cfb2h":"fixture"}'};
      calls.push(opts.body.get("f.req"));
      return {ok:true,text:async()=>JSON.stringify([["wrb.fr",method,JSON.stringify([method==="CCqFvf"?book:book.replace("1","2")])]])};
    }});
  ctx.importScripts=(...names)=>names.forEach(name=>vm.runInContext(fs.readFileSync(folder+"/"+name,"utf8"),ctx));
  ctx.importScripts("worker.js");
  return {ctx,calls};
}
for(const folder of ["extension","store"])test(folder+" starts and validates URLs",()=>{
  const {ctx}=load(folder);
  assert.equal(ctx.YTLMYouTube.videoId(video),"abc1234XYZ_");
  assert.equal(ctx.YTLMYouTube.videoId(video.replace(".com",".com.example.org")),null);
  if(folder==="extension") assert(ctx.YTLMPrivate.accepts({currentURL:"https://www.youtube.com/playlist?list=PL1234567890"}));
});
test("transcript to new notebook with simulated Chrome and Google",async()=>{
  const {ctx,calls}=load("store");
  await ctx.send({currentURL:video});
  assert.match(calls[1],/\[1:02\] Lecture text/);
  assert.equal(calls[2].url,"https://notebook.google.com/notebook/"+book);
});
test("no disclosure after tab switch or missing transcript",async()=>{
  const {ctx,calls}=load("store");
  await assert.rejects(ctx.send({currentURL:video.replace("abc","def")}));
  ctx.YTLMYouTube.inPage=async(t,id,a)=>a==="info"?{captions:[]}:null;
  await assert.rejects(ctx.send({currentURL:video}));
  assert.equal(calls.length,0);
});
