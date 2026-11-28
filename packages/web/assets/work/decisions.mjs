/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The navigation, Board and Waiting page share these authorized snapshots.
// At most four reads run at once; another notice during a read schedules one
// newer read, and the older answer cannot overwrite it.
export function decisions(get,parentSignal){
  const controller=new AbortController(),signal=AbortSignal.any([parentSignal,controller.signal]);
  let projects=[],names=new Map(),ids=new Map();
  const values=new Map(),errors=new Map(),queued=new Set(),active=new Set(),listeners=new Set();
  const settled=new Map();
  function changed(name){
    if(!signal.aborted)for(const listener of listeners)listener(name);
  }
  function pump(){
    for(const name of queued){
      if(signal.aborted||active.size>=4)break;
      if(active.has(name))continue;
      queued.delete(name);active.add(name);
      void read(name);
    }
  }
  async function read(name){
    const id=ids.get(name);
    const current=()=>!signal.aborted&&ids.has(name)&&ids.get(name)===id&&!queued.has(name);
    try{
      const result=await get("/projects/"+encodeURIComponent(name)+"/waiting",{signal});
      if(current()){values.set(name,result.items);errors.delete(name);changed(name);}
    }catch(error){
      if(current()){values.delete(name);errors.set(name,error);changed(name);}
    }finally{
      active.delete(name);
      if(!queued.has(name)){for(const done of settled.get(name)||[])done();settled.delete(name);}
      pump();
    }
  }
  function refresh(ids){
    for(const id of ids)if(names.has(id))queued.add(names.get(id));
    pump();
  }
  function catalogue(items){
    for(const p of items)if(ids.has(p.name)&&ids.get(p.name)!==p.id){values.delete(p.name);errors.delete(p.name);}
    ids=new Map(items.map(p=>[p.name,p.id]));
    projects=items;names=new Map(items.flatMap(p=>[[p.id,p.name],[p.name,p.name]]));
    for(const collection of [values,errors,queued])for(const name of collection.keys())if(!names.has(name))collection.delete(name);
    for(const [name,group] of settled)if(!names.has(name)){for(const done of group)done();settled.delete(name);}
    changed(null);
  }
  return {get projects(){return projects;},values,errors,refresh,catalogue,
    whenRead(name){
      if(!active.has(name)&&!queued.has(name))return Promise.resolve();
      return new Promise(resolve=>{
        if(!settled.has(name))settled.set(name,new Set());
        settled.get(name).add(resolve);
      });
    },
    get total(){return values.size===projects.length?[...values.values()].reduce((sum,rows)=>sum+rows.length,0):null;},
    listen(fn,life){listeners.add(fn);life.addEventListener("abort",()=>listeners.delete(fn),{once:true});},
    close(){controller.abort();listeners.clear();queued.clear();for(const group of settled.values())for(const done of group)done();settled.clear();}
  };
}
