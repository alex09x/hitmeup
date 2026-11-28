/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {spawn,spawnSync} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";

test("Chrome: Board refresh, Waiting focus, nav counts, Appearance and interrupted flights",{skip:!process.env.HMU_WEB_CHROME,timeout:30000},async()=>{
  const profile=await mkdtemp("/private/tmp/hmu-refresh-");
  // The page loads the compiled web assets, as the server does: some browser
  // modules exist only as TypeScript under assets/work.
  const built=await mkdtemp("/private/tmp/hmu-refresh-assets-");
  const compile=spawnSync(process.execPath,["run","build.ts",built],{cwd:fileURLToPath(new URL("..",import.meta.url)),encoding:"utf8"});
  assert.equal(compile.status,0,"web build failed\n"+compile.stdout+compile.stderr);
  const root=new URL("../../",import.meta.url),assets=pathToFileURL(built+"/");
  const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(request){
    const path=new URL(request.url).pathname;
    if(path==="/")return new Response(`<script type="module">
      import {verify} from '/web/tests/refresh-fixture.mjs';
      try{await verify();document.body.dataset.result='passed';}
      catch(e){document.body.dataset.result='failed';document.body.textContent=e.stack;}
    </script>` ,{headers:{"Content-Type":"text/html"}});
    if(!/^\/(assets\/work|web\/tests)\/[\w.-]+\.mjs$/.test(path))return new Response("Missing",{status:404});
    const file=path.startsWith("/assets/work/")?new URL(path.slice("/assets/work/".length),assets):new URL(path.slice(1),root);
    return new Response(Bun.file(file),{headers:{"Content-Type":"text/javascript"}});
  }});
  let proc;
  try{
    proc=spawn(process.env.HMU_WEB_CHROME,[
      "--headless=new","--disable-gpu","--no-first-run","--disable-background-networking",
      "--user-data-dir="+profile,"--dump-dom","--virtual-time-budget=4000",server.url.href
    ],{stdio:["ignore","pipe","pipe"]});
    let output="",errors="";proc.stdout.on("data",data=>output+=data);proc.stderr.on("data",data=>errors+=data);
    const result=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{proc.kill("SIGKILL");reject(Error("Chrome deadline exceeded"));},20000);
      proc.once("error",error=>{clearTimeout(timeout);reject(error);});
      proc.once("exit",(code,signal)=>{clearTimeout(timeout);resolve({code,signal});});
    });
    assert.equal(result.code,0,"Chrome exit signal: "+result.signal+"\n"+errors);assert.match(output,/data-result="passed"/,output);
  }finally{
    if(proc&&proc.exitCode===null&&proc.signalCode===null){
      proc.kill("SIGKILL");await new Promise(resolve=>proc.once("exit",resolve));
    }
    server.stop(true);await rm(profile,{recursive:true,force:true});await rm(built,{recursive:true,force:true});
  }
});
