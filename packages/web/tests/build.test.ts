/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, copyFile, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function eventually(check:()=>Promise<boolean>){
  const limit=Date.now()+4000;
  while(Date.now()<limit){
    if(await check().catch(()=>false))return;
    await Bun.sleep(20);
  }
  throw new Error("The watched asset did not reach its expected state.");
}

test("watch publishes edited TypeScript and leaves unrelated output alone",async()=>{
  const root=await mkdtemp(join(tmpdir(),"hmu-web-watch-"));
  const web=join(root,"web"), source=join(web,"assets/work"), output=join(root,"public");
  let watcher:ReturnType<typeof Bun.spawn>|undefined;
  try{
    await Promise.all([mkdir(source,{recursive:true}),mkdir(output)]);
    await copyFile(join(import.meta.dir,"../build.ts"),join(web,"build.ts"));
    await writeFile(join(output,"keep.txt"),"keep");
    await writeFile(join(source,"view.ts"),'export const message: string = "first";');
    watcher=Bun.spawn([process.execPath,"run","build.ts","--watch",output],{cwd:web,stdout:"ignore",stderr:"inherit"});
    const content=()=>readFile(join(output,"view.mjs"),"utf8");
    await eventually(async()=>(await content()).includes('"first"'));
    await writeFile(join(source,"view.ts"),'export const message: string = "next";');
    await eventually(async()=>(await content()).includes('"next"'));
    expect(await content()).not.toContain(": string");
    await unlink(join(source,"view.ts"));
    await eventually(async()=>!(await Bun.file(join(output,"view.mjs")).exists()));
    expect(await readFile(join(output,"keep.txt"),"utf8")).toBe("keep");
  }finally{
    if(watcher){watcher.kill();await watcher.exited;}
    await rm(root,{recursive:true,force:true});
  }
});
