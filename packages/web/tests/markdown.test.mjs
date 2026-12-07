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
import {parseMarkdown} from "../assets/work/markdown.mjs";

const walk=(n,f)=>{f(n);for(const k of [n.children,n.items].filter(Boolean))for(const c of k)walk(c,f)};
const pieces=(src)=>{const out=[];walk(parseMarkdown(src),n=>{if(n.type==="text"||n.type==="code"&&!("lang" in n))out.push(n)});return out};
const kinds=(src)=>{const out=[];walk(parseMarkdown(src),n=>out.push(n.type));return out};
const types=(nodes)=>nodes.map(n=>n.type);

test("headings, paragraphs and inline markup parse into the expected tree",()=>{
  const doc=parseMarkdown("# Title ##\n\nSome **bold** and *it* and _it2_ and `code` and [a](https://x.io/p).\n");
  assert.deepEqual(types(doc.children),["heading","paragraph"]);
  assert.equal(doc.children[0].level,1);
  assert.deepEqual(doc.children[0].children.map(n=>n.text),["Title"]);
  const p=doc.children[1].children;
  assert.deepEqual(types(p),["text","strong","text","em","text","em","text","code","text","link","text"]);
  assert.equal(p[1].children[0].text,"bold");
  assert.equal(p[7].text,"code");
  assert.equal(p[9].href,"https://x.io/p");
  assert.equal(p[9].children[0].text,"a");
});

test("lists nest by indent, ordered and bullet",()=>{
  const doc=parseMarkdown("- a\n  - b\n  - c\n- d\n\n1. one\n2. two\n   - deep");
  const [bul,ord]=doc.children;
  assert.equal(bul.type,"list");assert.equal(bul.ordered,false);
  assert.equal(bul.items.length,2);
  const sub=bul.items[0].children[1];
  assert.equal(sub.type,"list");assert.equal(sub.items.length,2);
  assert.equal(sub.items[1].children[0].children[0].text,"c");
  assert.equal(ord.ordered,true);assert.equal(ord.items.length,2);
  assert.equal(ord.items[1].children[1].items[0].children[0].children[0].text,"deep");
});

test("fenced code blocks keep their text and language",()=>{
  const doc=parseMarkdown("before\n\n```js\nlet **a** = 1;\n\nb\n```\nafter");
  assert.deepEqual(types(doc.children),["paragraph","code","paragraph"]);
  assert.equal(doc.children[1].lang,"js");
  assert.equal(doc.children[1].text,"let **a** = 1;\n\nb");
  assert.equal(parseMarkdown("```\nnever closed").children[0].text,"never closed");
});

test("every text piece slices back out of the source, in code points",()=>{
  const srcs=["# Привет 😀 **мир**\n\nA 😀 `x😀` [l😀](http://a.b) tail\n\n- 😀 one\n  1. two *em*\n- three\n\n```\ncode 😀\n```\n","plain\r\nCRLF **b**\r\n","a * b * c and 2*3*4 _x_y\n","<b>**x**</b> `` a`b `` [u](javascript:x) **unclosed"];
  for(const src of srcs){
    const cps=Array.from(src);let n=0;
    walk(parseMarkdown(src),t=>{
      if(typeof t.text==="string"&&t.start!==undefined){n++;assert.equal(cps.slice(t.start,t.end).join(""),t.text)}
    });
    assert.ok(n>0);
  }
  const t=pieces("😀 **b**").find(x=>x.text==="b");
  assert.deepEqual([t.start,t.end],[4,5]);
});

test("markers are outside the offsets of the text they mark",()=>{
  assert.deepEqual(pieces("## Head\n- **bold**").map(t=>[t.text,t.start,t.end]),[["Head",3,7],["bold",12,16]]);
});

test("raw HTML stays literal text",()=>{
  for(const src of ["<script>alert(1)</script>","<img src=x onerror=alert(1)>","a <b>x</b> b"]){
    assert.deepEqual(kinds(src),["document","paragraph","text"]);
    assert.equal(parseMarkdown(src).children[0].children[0].text,src);
  }
  assert.deepEqual(pieces("**<i>x</i>**").map(t=>t.text),["<i>x</i>"]);
});

test("only http, https and mailto targets become links",()=>{
  const links=(src)=>{const o=[];walk(parseMarkdown(src),n=>{if(n.type==="link")o.push(n.href)});return o};
  assert.deepEqual(links("[a](http://x) [b](https://y) [c](mailto:z@w)"),["http://x","https://y","mailto:z@w"]);
  for(const bad of ["javascript:alert(1)","JavaScript:alert(1)","data:text/html,x","vbscript:x","//evil","/rel"])
    assert.deepEqual(links(`[a](${bad})`),[],bad);
  const doc=parseMarkdown("[a](javascript:alert(1))");
  assert.equal(doc.children[0].children.map(n=>n.text).join(""),"[a](javascript:alert(1))");
});

test("the module has no import and no innerHTML",async()=>{
  const {readFile}=await import("node:fs/promises");
  const src=await readFile(new URL("../assets/work/markdown.mjs",import.meta.url),"utf8");
  assert.ok(!/innerHTML|^import /m.test(src));
});

test("a fenced block indented under a list item stays inside the item",()=>{
  const src="- item\n  ```js\n  a\n\n  b\n  ```\n- next\n";
  const doc=parseMarkdown(src);
  assert.deepEqual(types(doc.children),["list"]);
  const [one,two]=doc.children[0].items;
  assert.deepEqual(types(one.children),["paragraph","code"]);
  assert.equal(one.children[1].lang,"js");
  assert.equal(Array.from(src).slice(one.children[1].start,one.children[1].end).join(""),one.children[1].text);
  assert.deepEqual(types(two.children),["paragraph"]);
});

test("image syntax is plain text, not a link",()=>{
  const doc=parseMarkdown("![alt](https://example.com/a.png)");
  assert.deepEqual(kinds("![alt](https://example.com/a.png)").filter(t=>t==="link"),[]);
  assert.equal(doc.children[0].children.map(n=>n.text).join(""),"![alt](https://example.com/a.png)");
});

test("markdown delimiters inside raw HTML stay literal",()=>{
  for(const src of ['<img src="**x**">','<a title="`c`" href="[a](https://x)">']){
    const bad=[];walk(parseMarkdown(src),n=>{if(["strong","em","link"].includes(n.type)||n.type==="code"&&!("lang" in n))bad.push(n)});
    assert.deepEqual(bad,[],src);
  }
  const doc=parseMarkdown('<img src="**x**">');
  assert.deepEqual(types(doc.children[0].children),["text"]);
  assert.equal(doc.children[0].children[0].text,'<img src="**x**">');
});

test("link destination with balanced parentheses",()=>{
  const src="[doc](https://example.com/a_(b)) after";
  const p=parseMarkdown(src).children[0];
  assert.deepEqual(types(p.children),["link","text"]);
  assert.equal(p.children[0].href,"https://example.com/a_(b)");
  assert.equal(p.children[1].text," after");
});

test("content of a raw HTML element stays literal",()=>{
  const src="<script>**text** `x` [a](https://x)</script> and **bold**";
  const p=parseMarkdown(src).children[0];
  assert.deepEqual(types(p.children),["text","strong"]);
  assert.equal(p.children[0].text,"<script>**text** `x` [a](https://x)</script> and ");
  const q=parseMarkdown("*a <b>*x*</b> c*").children[0];
  assert.deepEqual(types(q.children),["em"]);
  assert.deepEqual(types(q.children[0].children),["text"]);
});
