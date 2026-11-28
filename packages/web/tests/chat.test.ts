/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {test,expect,beforeEach,afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name:"web-public-modules",setup(build){build.onResolve({filter:/chat-view\.mjs$/},()=>({path:import.meta.dir+"/../assets/work/chat-view.ts"}));}});
const {openChat}=await import("../assets/work/chat.ts");
const {sendAddress,chatKey}=await import("../assets/work/chat-view.ts");
class Element {
  tagName:string; children:any[]=[];dataset:any={};attributes:any={};handlers:any={};className="";value="";disabled=false;
  classList={add:()=>{}};
  constructor(tag:string){this.tagName=tag;}
  append(...nodes:any[]){this.children.push(...nodes.filter(n=>n!=null));}
  replaceChildren(...nodes:any[]){this.children=[];this.append(...nodes);}
  setAttribute(k:string,v:any){this.attributes[k]=v;}
  addEventListener(k:string,v:any){this.handlers[k]=v;}
  get textContent():string{return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
}
const old=globalThis.document;
beforeEach(()=>{globalThis.document={createElement:(tag:string)=>new Element(tag)} as any;});
afterEach(()=>{globalThis.document=old;});
const all=(n:any):any[]=>[n,...n.children.filter((v:any)=>v instanceof Element).flatMap(all)];
const find=(root:any,text:string)=>all(root).find(n=>n.tagName==="button"&&n.textContent===text);
const group={kind:"group",id:"g",name:"general",ref:"#general",my_role:"member"};
const message=(id="m",extra={})=>({id,seq:1,chat:{kind:"group",id:"g"},from:{id:"p",name:"Alice"},created_at:"2026-11-25T10:00:00Z",body:"Hello",...extra});
function fixture(extra:any={}){
  const calls:any[]=[],composers:any[]=[],actions:any[]=[],navigations:any[]=[];
  const abort=new AbortController();
  const api=async(path:string,opts:any={})=>{
    calls.push([path,opts]);
    if(path.endsWith("/chats"))return {items:[group]};
    if(path.includes("/groups/"))return {pins:"members"};
    if(path.endsWith("/pins"))return {items:[]};
    if(path.includes("/messages?"))return {items:[message()],next:null};
    if(path.endsWith("/messages/child"))return message("child",{reply_to:"m",thread:"m"});
    if(path.endsWith("/threads/child?summaries=1"))return {items:[message(),message("child",{seq:2,reply_to:"m"})]};
    throw new Error("Unexpected path "+path);
  };
  const ctx:any={api,scope:"/projects/p",project:"p",user:{principal_id:"p"},role:"member",chat:"#general",signal:abort.signal,
    go:(v:any)=>navigations.push(v),link:(v:any)=>JSON.stringify(v),chatTools:{
      composer:(c:any,o:any)=>{const node=new Element("textarea");composers.push({ctx:c,opts:o,node});return node;},
      messageActions:(c:any,m:any,o:any)=>{actions.push({ctx:c,msg:m,opts:o});return new Element("div");}
    },...extra};
  return {ctx,calls,composers,actions,navigations,abort};
}
test("synchronous screen groups real chats and preserves composer and draft on refresh",async()=>{
  const f=fixture(),screen=openChat(f.ctx);expect(screen.root).toBeDefined();expect((screen as any).then).toBeUndefined();
  await screen.refresh();expect(screen.root.textContent).toContain("Groups");expect(screen.root.textContent).toContain("Direct");
  expect(screen.root.textContent).toContain("Alice");f.composers[0].node.value="unsent";
  await screen.refresh();expect(f.composers.length).toBe(1);expect(f.composers[0].node.value).toBe("unsent");
  expect(f.composers[0].opts.key).toBe(chatKey("p","#general"));
});
test("thread returns to chat and replies to chosen nested message",async()=>{
  const f=fixture({thread:"child"}),screen=openChat(f.ctx);await screen.refresh();
  expect(f.composers[0].opts.replyTo).toBe("child");
  expect(f.calls.some(([p])=>p.endsWith("/threads/child?summaries=1"))).toBe(true);
  expect(f.calls.some(([p])=>p.includes("/chats/%23general/messages"))).toBe(false);
  expect(all(screen.root).some(n=>n.tagName==="a"&&n.textContent==="← Back to conversation")).toBe(true);
  f.actions[0].opts.onReply();expect(f.navigations[0].thread).toBe("m");
});
test("access loss clears transcript and disables stale mutation handlers",async()=>{
  const f=fixture(),screen=openChat(f.ctx);await screen.refresh();const stale=f.composers[0].ctx;
  f.ctx.api=async()=>{throw Object.assign(new Error("Denied"),{status:403});};await screen.refresh();
  expect(screen.root.textContent).not.toContain("Hello");expect(all(screen.root).some(n=>n.tagName==="textarea")).toBe(false);
  await expect(stale.api("/send",{method:"POST"})).rejects.toThrow("permissions");
});
test("read only and tombstones suppress posting and deleted content",async()=>{
  const f=fixture({role:"auditor"}),base=f.ctx.api;
  f.ctx.api=async(p:string,o:any)=>p.includes("/messages?")?{items:[message("m",{deleted:{at:"now"},body:"secret",attachments:[{name:"secret.txt"}]})]}:base(p,o);
  const screen=openChat(f.ctx);await screen.refresh();expect(f.composers.length).toBe(0);
  expect(screen.root.textContent).toContain("Message deleted");expect(screen.root.textContent).not.toContain("secret");
});
test("DM sends use authorized id instead of display name",()=>{
  expect(sendAddress({kind:"dm",id:"DMID",with:[{name:"unsafe"}]})).toBe("DMID");
});
test("new DM creates nothing on read and resolves receipt address",async()=>{
  const f=fixture({chat:undefined}),base=f.ctx.api;
  f.ctx.api=async(p:string,o:any)=>{if(p.includes("dm%3A"))throw Object.assign(new Error("Not created"),{status:404});return base(p,o);};
  const screen=openChat(f.ctx);await screen.refresh();const input=all(screen.root).find(n=>n.attributes["aria-label"]==="Recipient address");
  input.value="@alice";await find(screen.root,"Continue").handlers.click();
  expect(f.navigations[0].chat).toBe("dm:@alice");
  const direct=openChat({...f.ctx,chat:"dm:@alice"});await direct.refresh();
  expect(f.composers[0].opts.address).toBe("dm:@alice");expect(f.calls.every(([,o])=>!o.method)).toBe(true);
  await f.composers[0].opts.onSent({message:{chat:{kind:"dm",id:"ACTUAL"}}});expect(f.navigations.at(-1).chat).toBe("ACTUAL");
});
test("older pages are reauthorized and ordered chronologically",async()=>{
  const f=fixture(),base=f.ctx.api;
  f.ctx.api=async(p:string,o:any)=>p.includes("/messages?")?p.includes("before=")?{items:[message("older",{seq:0,body:"Older"})],next:null}:{items:[message()],next:"1"}:base(p,o);
  const screen=openChat(f.ctx);await screen.refresh();await find(screen.root,"Load older messages").handlers.click();
  expect(all(screen.root).filter(n=>n.dataset.message).map(n=>n.dataset.message)).toEqual(["older","m"]);
});
test("abort prevents stale refresh from repopulating DOM",async()=>{
  const f=fixture(),base=f.ctx.api;let release:any;
  f.ctx.api=(p:string,o:any)=>p.endsWith("/chats")?new Promise(r=>release=r):base(p,o);
  const screen=openChat(f.ctx),pending=screen.refresh();f.abort.abort();release({items:[group]});await pending;
  expect(screen.root.textContent).toBe("");
});
test("pins open their thread and attachments use authenticated downloads",async()=>{
  const f=fixture(),base=f.ctx.api, downloaded=[];
  const m=message("file",{attachments:[{name:"live.txt",sha256:"abc"},{name:"old.txt",expired:true},{name:"remote.txt",available:false}]});
  f.ctx.chatTools.downloadFile=async(_ctx,file)=>downloaded.push(file.name);
  f.ctx.api=async(p:string,o:any)=>p.endsWith("/pins")?{items:[{message:message("pin",{body:"Pinned text"})}]}:p.includes("/messages?")?{items:[m]}:base(p,o);
  const screen=openChat(f.ctx);await screen.refresh();
  expect(screen.root.textContent).toContain("Pinned text");expect(screen.root.textContent).toContain("old.txt · expired");
  const live=find(screen.root,"live.txt");expect(live).toBeDefined();await live.handlers.click();expect(downloaded).toEqual(["live.txt"]);
});
test("latest refresh wins when older authorization response arrives last",async()=>{
  const f=fixture(),base=f.ctx.api;let release:any,first=true;
  f.ctx.api=(p:string,o:any)=>{if(p.endsWith("/chats")&&first){first=false;return new Promise(r=>release=r);}return base(p,o);};
  const screen=openChat(f.ctx),older=screen.refresh();await screen.refresh();
  release({items:[]});await older;expect(screen.root.textContent).toContain("Hello");expect(f.composers.length).toBe(1);
});
test("group creation is explicit and carries an idempotency key",async()=>{
  const f=fixture({chat:undefined}),base=f.ctx.api;
  f.ctx.api=async(p:string,o:any={})=>{if(o.method==="POST"){f.calls.push([p,o]);return {name:"design"};}return base(p,o);};
  const screen=openChat(f.ctx);await screen.refresh();expect(f.calls.every(([,o])=>!o.method)).toBe(true);
  const field=all(screen.root).find(n=>n.attributes["aria-label"]==="Group name");field.value="design";
  await find(screen.root,"Create group").handlers.click();const [,opts]=f.calls.find(([,o])=>o.method==="POST");
  expect(opts.body).toEqual({name:"design"});expect(opts.key).toBeTruthy();expect(f.navigations[0].chat).toBe("#design");
});

test("superseding a read keeps the visit; a changed floor hides old rows while the next read waits",async()=>{
  const f=fixture(),original=f.ctx.api;let floor=1,release:any;
  f.ctx.api=async(p:string,o:any)=>{
    if(p.endsWith("/chats"))return {items:[{...group,read_scope:{floor}}]};
    if(floor===2&&p.includes("/messages?"))return new Promise(resolve=>{release=resolve;});
    return original(p,o);
  };
  const screen=openChat(f.ctx),first=new AbortController();
  await screen.refresh({signal:first.signal});first.abort();await screen.refresh();
  expect(screen.root.textContent).toContain("Hello");
  const former=f.composers[0].ctx;floor=2;const pending=screen.refresh();
  while(!release)await new Promise(resolve=>setTimeout(resolve,0));
  expect(screen.root.textContent).not.toContain("Hello");
  await expect(former.api("/write",{method:"POST"})).rejects.toThrow("permissions");
  release({items:[message("new",{body:"Current floor"})]});
  await pending;expect(screen.root.textContent).toContain("Current floor");
});
test("Board updates share one linked summary in the group",async()=>{
  const f=fixture(),base=f.ctx.api;
  const root=message("W",{thread:"W",work_event:true,body:"Request faq: Write the guide"});
  const later=message("E",{thread:"W",work_event:true,body:"Coordinator took a Shape Run.",seq:2});
  f.ctx.api=async(p:string,o:any)=>p.includes("/messages?")?{items:[root,later,message("ordinary",{body:"Could you review this?"})],
    thread_summaries:{W:{root_id:"W",root,replies:0,updates:1,last_at:root.created_at,work:{code:"faq",request:"faq",title:"Write the guide"}}}}:base(p,o);
  const screen=openChat(f.ctx);await screen.refresh();
  const groups=all(screen.root).filter(n=>n.className==="chat-work-summary");
  expect(groups.length).toBe(1);expect(groups[0].textContent).toContain("1 update");expect(screen.root.textContent).not.toContain("Coordinator took");
  expect(screen.root.textContent).toContain("Could you review this?");
});

test("a failing refresh that supersedes revalidation cannot reveal the old transcript",async()=>{
  const f=fixture(),base=f.ctx.api,screen=openChat(f.ctx);
  await screen.refresh();
  let release:any,called=0;
  f.ctx.api=async(path:string,options:any)=>{
    if(path.includes("/messages?")){
      if(++called===1)return new Promise(res=>{release=res;});
      throw Object.assign(new Error("Try again"),{status:503});
    }
    return base(path,options);
  };
  const validation=screen.refresh({recheck:true});
  while(!release)await new Promise(res=>setTimeout(res,0));
  expect(screen.root.inert).toBe(true);
  await expect(screen.refresh()).rejects.toThrow("Try again");
  expect(screen.root.textContent).not.toContain("Hello");
  release({items:[message()]});await expect(validation).rejects.toThrow("Try again");
  expect(screen.root.textContent).not.toContain("Hello");
});

test("first DM found after directory snapshot refetches its authorized summary",async()=>{
  const f=fixture({chat:"dm:@alice"}),base=f.ctx.api;let snapshots=0;
  const dm={kind:"dm",id:"direct",ref:"direct",may_post:true};
  f.ctx.api=async(p:string,o:any)=>{
    if(p.endsWith("/chats"))return {items:++snapshots===1?[]:[dm]};
    if(p.includes("/messages?"))return {items:[message("first",{chat:dm})],next:null};
    return base(p,o);
  };
  const screen=openChat(f.ctx);await screen.refresh();
  expect(snapshots).toBe(2);expect(f.composers[0].opts.address).toBe("direct");
});

test("authorized thread omitted from directory opens read only",async()=>{
  const f=fixture({chat:"g",thread:"child"}),base=f.ctx.api;
  f.ctx.api=async(p:string,o:any)=>p.endsWith("/chats")?{items:[]}:base(p,o);
  const screen=openChat(f.ctx);await screen.refresh();
  expect(screen.root.textContent).toContain("Hello");expect(f.composers.length).toBe(0);
});

test("pin snapshot drives the message action state",async()=>{
  const f=fixture(),base=f.ctx.api;
  f.ctx.api=async(p:string,o:any)=>p.endsWith("/pins")?{items:[{message:message()}]}:base(p,o);
  const screen=openChat(f.ctx);await screen.refresh();
  expect(f.actions[0].msg.pinned).toBe(true);
});

test("catalogue recheck retires a chat-local read already in flight",async()=>{
  const f=fixture(),base=f.ctx.api,screen=openChat(f.ctx);
  await screen.refresh();
  let release:any,hold=true;
  f.ctx.api=async(path:string,o:any)=>{
    if(hold&&path.includes("/messages?"))return new Promise(res=>{release=res;});
    return base(path,o);
  };
  const older=screen.refresh();
  while(!release)await new Promise(res=>setTimeout(res,0));
  screen.recheck();
  release({items:[message("late",{body:"retired reply"})]});
  await older;
  expect(screen.root.inert).toBe(true);
  expect(screen.root.textContent).not.toContain("retired reply");
  expect(await screen.refresh()).toBe(false);
  hold=false;await screen.refresh({recheck:true});
  expect(screen.root.inert).toBe(false);
});

test("creating a group holds the reload while it runs and while its result is unknown",async()=>{
  const {pending}=await import("../assets/work/draft-store.ts");
  const f=fixture({chat:undefined}),base=f.ctx.api,posts:any[]=[];let fail:any,answer:any;
  f.ctx.api=(p:string,o:any={})=>{if(o.method==="POST"){posts.push(o);return new Promise((r,j)=>{answer=r;fail=j;});}return base(p,o);};
  const screen=openChat(f.ctx);await screen.refresh();
  all(screen.root).find(n=>n.attributes["aria-label"]==="Group name").value="design";
  const clicked=find(screen.root,"Create group").handlers.click();
  expect(posts[0].signal).toBeUndefined();
  expect(pending().blockers.join(" ")).toContain("A group is being created in project p");
  // The screen is left; the answer never comes.
  f.abort.abort();fail(new TypeError("offline"));await clicked;
  expect(pending().blockers.join(" ")).toContain("Whether the group in project p was created is unknown");
  // Back in the chats the same name goes again with the same key.
  const back=new AbortController(),again=openChat({...f.ctx,signal:back.signal});await again.refresh();
  const field=all(again.root).find(n=>n.attributes["aria-label"]==="Group name");
  expect(field.value).toBe("design");expect(again.root.textContent).toContain("unknown");
  const retry=find(again.root,"Create group").handlers.click();
  expect(posts[1].key).toBe(posts[0].key);
  answer({name:"design"});await retry;
  expect(pending().blockers.join(" ")).not.toContain("in project p");
  expect(f.navigations.at(-1).chat).toBe("#design");
});
test("a kept edit of a message on an older page reads back to that page",async()=>{
  const f=fixture(),base=f.ctx.api,reads:string[]=[];
  f.ctx.chatTools.keptEditIds=()=>["older"];
  f.ctx.api=async(p:string,o:any)=>{
    if(!p.includes("/messages?"))return base(p,o);
    reads.push(p);
    return p.includes("before=")?{items:[message("older",{seq:0,body:"Older"})],next:null}:{items:[message()],next:"1"};
  };
  const screen=openChat(f.ctx);await screen.refresh();
  expect(reads.length).toBe(2);
  expect(f.actions.some(a=>a.msg.id==="older")).toBe(true);
  // Later reads keep the page that was read.
  await screen.refresh();expect(reads.length).toBe(4);
});
test("a thread that is gone keeps its kept reply readable when the chat is still listed",async()=>{
  const shown:any[]=[];
  const f=fixture({thread:"gone"}),base=f.ctx.api;
  f.ctx.chatTools.showUnplacedChats=(_c:any,items:any[])=>shown.push(items);
  f.ctx.api=async(p:string,o:any)=>{if(p.endsWith("/messages/gone"))throw Object.assign(new Error("Not found"),{status:404});return base(p,o);};
  const screen=openChat(f.ctx);await screen.refresh();
  expect(screen.root.textContent).toContain("Not found");
  expect(shown).toEqual([[group]]);
  // A chat the list no longer gives shows nothing.
  const g=fixture({thread:"gone"}),gbase=g.ctx.api,gone:any[]=[];
  g.ctx.chatTools.showUnplacedChats=(_c:any,items:any[])=>gone.push(items);
  g.ctx.api=async(p:string,o:any)=>{if(p.endsWith("/chats"))return {items:[]};if(p.endsWith("/messages/gone"))throw Object.assign(new Error("Not found"),{status:404});return gbase(p,o);};
  await openChat(g.ctx).refresh();
  expect(gone).toEqual([]);
});
