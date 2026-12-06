/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A small DOM for tests that mount the work board and run its reconciliation
// (updateBoard) with no browser: nodes, attributes, selectors, bubbling events,
// serialization and focus. Not a general DOM; it has what the board uses.
type Handler=(event:any)=>void;

export class Text {
  nodeType=3;nodeName="#text";parentNode:Element|null=null;data:string;
  constructor(data:string){this.data=data;}
  get textContent(){return this.data;}
  get parentElement(){return this.parentNode;}
  get isConnected(){return !!this.parentNode&&this.parentNode.isConnected;}
  get nextSibling(){return sibling(this,1);}
  replaceData(at:number,count:number,value:string){this.data=this.data.slice(0,at)+value+this.data.slice(at+count);}
  cloneNode(){return new Text(this.data);}
  remove(){this.parentNode?.removeChild(this);}
  isEqualNode(other:any){return other instanceof Text&&other.data===this.data;}
  get outerHTML(){return this.data;}
}
const sibling=(n:any,step:number)=>{
  const list=n.parentNode?.childNodes;if(!list)return null;
  return list[list.indexOf(n)+step]??null;
};
const kebab=(s:string)=>"data-"+s.replace(/[A-Z]/g,c=>"-"+c.toLowerCase());
const camel=(s:string)=>s.slice(5).replace(/-./g,c=>c[1].toUpperCase());

function compound(node:Element,simple:string){
  const m=/^([a-z0-9]*)((?:\.[\w-]+|\[[\w-]+(?:=(?:'[^']*'|"[^"]*"|[^\]]*))?\])*)$/i.exec(simple);
  if(!m)throw Error("selector not supported: "+simple);
  if(m[1]&&m[1].toUpperCase()!==node.tagName)return false;
  for(const part of m[2].match(/\.[\w-]+|\[[^\]]*\]/g)??[]){
    if(part[0]==="."){if(!node.className.split(/\s+/).includes(part.slice(1)))return false;continue;}
    const [name,raw]=part.slice(1,-1).split("=");
    if(!node.hasAttribute(name))return false;
    if(raw!==undefined&&node.getAttribute(name)!==raw.replace(/^['"]|['"]$/g,""))return false;
  }
  return true;
}

export class Element {
  nodeType=1;tagName:string;nodeName:string;childNodes:any[]=[];parentNode:Element|null=null;
  attrs=new Map<string,string>();handlers:Record<string,Handler[]>={};style:any={};
  value="";disabled=false;checked=false;options:any[]=[];scrollHeight=0;offsetHeight=0;clientHeight=0;
  constructor(tag:string){this.tagName=this.nodeName=tag.toUpperCase();}
  get dataset(){
    const owner=this;
    return new Proxy({} as Record<string,string>,{
      get:(_,k:string)=>owner.attrs.get(kebab(k)),
      set:(_,k:string,v)=>{owner.attrs.set(kebab(k),String(v));return true;},
      ownKeys:()=>[...owner.attrs.keys()].filter(k=>k.startsWith("data-")).map(camel),
      getOwnPropertyDescriptor:(_,k:string)=>owner.attrs.has(kebab(k))?{enumerable:true,configurable:true}:undefined,
    });
  }
  get className(){return this.attrs.get("class")??"";}
  set className(v:string){this.attrs.set("class",v);}
  get classList(){
    const owner=this;
    const list=()=>owner.className.split(/\s+/).filter(Boolean);
    return {
      contains:(c:string)=>list().includes(c),
      add:(...c:string[])=>{owner.className=[...new Set([...list(),...c])].join(" ");},
      remove:(...c:string[])=>{owner.className=list().filter(x=>!c.includes(x)).join(" ");},
      toggle:(c:string,on?:boolean)=>{const has=list().includes(c);const want=on??!has;
        owner.className=want?[...new Set([...list(),c])].join(" "):list().filter(x=>x!==c).join(" ");return want;},
    };
  }
  get href(){return this.attrs.get("href")??"";}
  set href(v:string){this.attrs.set("href",v);}
  get type(){return this.attrs.get("type")??"";}
  set type(v:string){this.attrs.set("type",v);}
  get title(){return this.attrs.get("title")??"";}
  set title(v:string){this.attrs.set("title",v);}
  get attributes(){return [...this.attrs].map(([name,value])=>({name,value}));}
  setAttribute(k:string,v:any){this.attrs.set(k,String(v));}
  getAttribute(k:string){return this.attrs.get(k)??null;}
  hasAttribute(k:string){return this.attrs.has(k);}
  removeAttribute(k:string){this.attrs.delete(k);}
  get children(){return this.childNodes.filter(n=>n instanceof Element);}
  get firstChild(){return this.childNodes[0]??null;}
  get firstElementChild(){return this.children[0]??null;}
  get nextSibling(){return sibling(this,1);}
  get nextElementSibling(){
    for(let n=sibling(this,1);n;n=sibling(n,1))if(n instanceof Element)return n;
    return null;
  }
  get parentElement(){return this.parentNode;}
  get isConnected():boolean{return this.parentNode?this.parentNode.isConnected:this===document.body;}
  get elements(){return this.descendants().filter(n=>["TEXTAREA","SELECT","BUTTON","INPUT"].includes(n.tagName));}
  descendants():Element[]{return this.children.flatMap(c=>[c,...c.descendants()]);}
  append(...nodes:any[]){for(const n of nodes)if(n!=null)this.insertBefore(typeof n==="object"?n:new Text(String(n)),null);}
  insertBefore(node:any,ref:any){
    node.parentNode?.removeChild(node);
    const at=ref?this.childNodes.indexOf(ref):-1;
    if(at<0)this.childNodes.push(node);else this.childNodes.splice(at,0,node);
    node.parentNode=this;return node;
  }
  removeChild(node:any){
    const at=this.childNodes.indexOf(node);
    if(at>=0)this.childNodes.splice(at,1);
    node.parentNode=null;
  }
  remove(){this.parentNode?.removeChild(this);}
  replaceWith(next:any){const parent=this.parentNode;if(!parent)return;parent.insertBefore(next,this);parent.removeChild(this);}
  replaceChildren(...nodes:any[]){for(const n of [...this.childNodes])this.removeChild(n);this.append(...nodes);}
  contains(node:any){for(let n=node;n;n=n.parentNode)if(n===this)return true;return false;}
  add(option:any){this.options.push(option);if(this.options.length===1)this.value=option.value;}
  get textContent():string{return this.childNodes.map(n=>n.textContent).join("");}
  set textContent(v:string){this.replaceChildren(String(v));}
  get innerHTML(){return this.childNodes.map(n=>n.outerHTML).join("");}
  get outerHTML():string{
    const attrs=[...this.attrs].map(([k,v])=>" "+k+'="'+v+'"').join("");
    return "<"+this.tagName+attrs+">"+this.innerHTML+"</"+this.tagName+">";
  }
  isEqualNode(other:any){return other instanceof Element&&other.outerHTML===this.outerHTML;}
  cloneNode(deep=false){
    const copy=new Element(this.tagName);
    for(const [k,v] of this.attrs)copy.attrs.set(k,v);
    if(deep)for(const c of this.childNodes)copy.append(c.cloneNode(true));
    return copy;
  }
  matches(selector:string){return compound(this,selector);}
  closest(selector:string){for(let n:Element|null=this;n;n=n.parentNode)if(n.matches(selector))return n;return null;}
  querySelectorAll(selector:string){
    const parts=selector.trim().split(/\s+/),last=parts.pop()!;
    return this.descendants().filter(n=>n.matches(last)&&parts.every(p=>{
      for(let a=n.parentNode;a&&a!==this.parentNode;a=a.parentNode)if(a.matches(p))return true;
      return false;
    }));
  }
  querySelector(selector:string){return this.querySelectorAll(selector)[0]??null;}
  getBoundingClientRect(){return {x:0,y:0,width:0,height:0,left:0,top:0,toJSON(){return {};}};}
  addEventListener(type:string,fn:Handler){(this.handlers[type]??=[]).push(fn);}
  // Events bubble from the target up to the root, as in a browser.
  dispatch(type:string,extra:any={}){
    let prevented=false;
    const event={type,target:this,preventDefault(){prevented=true;},...extra};
    for(let n:Element|null=this;n;n=n.parentNode)for(const fn of n.handlers[type]??[])fn(event);
    return prevented;
  }
  click(){this.dispatch("click");}
  focus(){(document as any).activeElement=this;}
  requestSubmit(){this.dispatch("submit");}
}

export function installDom(){
  const body=new Element("body");
  const saved={document:globalThis.document,Option:(globalThis as any).Option,
    matchMedia:(globalThis as any).matchMedia,CSS:(globalThis as any).CSS};
  globalThis.document={createElement:(tag:string)=>new Element(tag),body,activeElement:body} as any;
  (globalThis as any).Option=class{text:string;value:string;constructor(t:string,v:string){this.text=t;this.value=v;}};
  (globalThis as any).matchMedia=()=>({matches:true});
  (globalThis as any).CSS={escape:(s:string)=>s};
  return {body,restore(){
    globalThis.document=saved.document;(globalThis as any).Option=saved.Option;
    (globalThis as any).matchMedia=saved.matchMedia;(globalThis as any).CSS=saved.CSS;
  }};
}
