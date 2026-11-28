/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import assert from "node:assert/strict";
import test from "node:test";
import {api,link,route,itemLocation} from "../assets/work/data.mjs";
import {decisions} from "../assets/work/decisions.mjs";
import {answerBody} from "../assets/work/detail.mjs";
import {follow,readEvents} from "../assets/work/stream.mjs";
import {stateText} from "../assets/work/board.mjs";

test("malformed addresses and ended Tickets have definite labels",()=>{
  assert.deepEqual(route("/app/p/%ZZ"),{view:"missing"});
  for(const [state,label] of [["done","Done"],["cancelled","Cancelled"],["superseded","Superseded"]]){
    assert.equal(stateText({state,delegation:{state:"accepted",peer:"lab"},waits:"person",blocked_by:["other"]}),label);
  }
});

test("a Ticket waits for another one only while that one has not ended",()=>{
  const done={name:"agents#2",state:"done"},open={name:"agents#3",state:"running"};
  assert.equal(stateText({state:"running",blocked_by:[done]}),"Run in progress");
  assert.equal(stateText({state:"backlog",blocked_by:[done,open]}),"Waits for another Ticket");
  assert.equal(stateText({state:"ready",blocked_by:[done]}),"Waits for a Runner");
  assert.equal(stateText({state:"running",blocked_by:[open]}),"Run in progress");
});

test("a retired 401 response has no effect on a newer page",async t=>{
  const ctrl=new AbortController(),redirects=[];
  globalThis.document={body:{dataset:{csrfCookie:"csrf"}},cookie:""};
  globalThis.location={pathname:"/app",replace:url=>redirects.push(url)};
  t.mock.method(globalThis,"fetch",async()=>({status:401,ok:false,json:async()=>{
    ctrl.abort();return {error:{code:"auth.invalid"}};
  }}));
  try{
    await assert.rejects(api("/projects",{signal:ctrl.signal}),{name:"AbortError"});
    assert.deepEqual(redirects,[]);
  }finally{delete globalThis.document;delete globalThis.location;}
});

test("short connections back off and an unprocessed event is retried",async t=>{
  const ctrl=new AbortController(),cursors=[],delays=[];
  globalThis.document={body:{dataset:{csrfCookie:"csrf"}},cookie:""};
  const timer=globalThis.setTimeout;
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{delays.push(ms);return timer(fn,0);});
  // Only this follow's stream requests count: in a run of every package's
  // tests, work left by other files may call fetch meanwhile.
  const real=globalThis.fetch;
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    if(!String(url).endsWith("/work-stream")||options?.headers?.Accept!=="text/event-stream")return real(url,options);
    cursors.push(options.headers["Last-Event-ID"]||"");
    const n=cursors.length;
    const frame=(n===1?"event: ready\nid: one":"event: work\nid: two")+"\ndata: {}\n\n";
    return new Response(frame,{headers:{"content-type":"text/event-stream"}});
  });
  try{
    await follow(ctrl.signal,async()=>{
      if(cursors.length===2)throw new Error("Snapshot failed");
      if(cursors.length===3)ctrl.abort();
    },()=>{});
    assert.deepEqual(cursors,["","one","one"]);
    assert.deepEqual(delays,[1000,2000]);
  }finally{delete globalThis.document;}
});

test("waiting opens the exact Ticket and project, including from a deep link",()=>{
  const url=link(itemLocation("lab",{kind:"ticket",name:"guide#12"}));
  assert.deepEqual(route(url),{view:"ticket",project:"lab",request:"guide",ticket:"12"});
  assert.deepEqual(route(link({project:"site",request:"guide"})),{view:"request",project:"site",request:"guide"});
  assert.equal(route("/app/p/site/r/guide/t/0").view,"missing");
  for (const loc of [{view:"chat",project:"site"},{view:"chat",project:"site",chat:"#dev"},
    {view:"chat",project:"site",chat:"dm:@lab/name",thread:"M12"}])assert.deepEqual(route(link(loc)),loc);
  assert.equal(route("/app/p/site/chats/%XX").view,"missing");
  assert.deepEqual(answerBody(3,[1,0]),{round:3,choices:"1b,2a"});
});

test("one hundred project reads stay bounded and a refused project is visible as missing coverage",async()=>{
  const projects=Array.from({length:100},(_,i)=>({name:"p"+i}));
  let active=0,max=0,reads=0,coverage=0;
  async function get(path){
    reads++;max=Math.max(max,++active);
    await new Promise(resolve=>setImmediate(resolve));active--;
    if(path==="/projects/p32/waiting")throw new Error("Access changed.");
    return {items:[{kind:"request",name:"guide"}]};
  }
  const life=new AbortController(),store=decisions(get,life.signal);
  store.catalogue(projects);
  await new Promise(resolve=>{
    store.listen(()=>{coverage=store.values.size+store.errors.size;if(coverage===100)resolve();},life.signal);
    store.refresh(projects.map(p=>p.name));
  });
  const {values:result,errors}=store;
  assert.equal(store.total,null);
  store.catalogue(projects.filter(p=>p.name!=="p32"));
  assert.equal(store.total,99);
  life.abort();store.close();
  assert.equal(reads,100);assert.equal(max,4);assert.equal(coverage,99);
  assert.equal(result.size,99);assert.equal(errors.size,0);
});

test("reused project names discard rows and ignore retired success and failure",async()=>{
  for(const reject of [false,true]){
    const life=new AbortController(),reads=[];
    const store=decisions(()=>new Promise((resolve,reject)=>reads.push({resolve,reject})),life.signal);
    try{
      store.catalogue([{name:"same",id:"old"}]);store.refresh(["old"]);
      reads[0].resolve({items:[{name:"old row"}]});await store.whenRead("same");
      store.refresh(["old"]);
      store.catalogue([{name:"same",id:"replacement"}]);
      assert.equal(store.values.has("same"),false);assert.equal(store.total,null);
      store.refresh(["replacement"]);
      if(reject)reads[1].reject(new Error("retired"));else reads[1].resolve({items:[{name:"stale"}]});
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(store.values.has("same"),false);assert.equal(store.errors.has("same"),false);
      reads[2].resolve({items:[{name:"new row"}]});await store.whenRead("same");
      assert.deepEqual(store.values.get("same"),[{name:"new row"}]);
    }finally{store.close();}
  }
});

test("fragmented HTTP notifications preserve cursors and ignore heartbeat comments",async()=>{
  const input=': ping\r\n\r\nid: a\nevent: ready\ndata: {}\n\nevent: work\nid: b\ndata: {"projects":["lab"]}\n\n';
  const bytes=new TextEncoder().encode(input);
  const body=new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close();}});
  const got=[];await readEvents(body,e=>got.push(e));
  assert.deepEqual(got,[{type:"ready",id:"a",data:{}},{type:"work",id:"b",data:{projects:["lab"]}}]);
});
