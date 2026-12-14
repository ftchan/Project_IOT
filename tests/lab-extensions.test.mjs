import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("lab pages query, compare and save without invoking device routes", async t => {
  const vite = await createServer({ configFile:false, appType:"custom", cacheDir:"node_modules/.vite-lab-test",
    resolve:{alias:{"@":fileURLToPath(new URL("../src",import.meta.url))}},
    optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false,hmr:false,watch:null} });
  t.after(() => vite.close());
  const { window } = new JSDOM("<main></main>",{url:"http://localhost/",pretendToBeVisual:true});
  const calls = [];
  const docs = [];
  let generation = false;
  const settings = {minSaturation:65,minRedDifference:24,minCoveragePct:92,maxGapPx:12,minWidthPx:6,maxWidthPx:26,
    maxWidthSpreadPx:14,maxOutsidePixels:100,imageQuality:{maxGlarePct:4,maxDarkPct:25,minSharpness:12}};
  const versions = [];
  const item = {id:"one",name:"frame.png",revision:0,strokes:[],split:"exclude",digest:"a".repeat(64)};
  const globals = {window,document:window.document,location:window.location, FormData:window.FormData,
    IS_REACT_ACT_ENVIRONMENT:true, fetch: async (path,opts) => {
      const url = new URL(path,window.location).pathname;
      calls.push(url);
      const result = (data) => Response.json(data);
      switch(url) {
        case "/api/v1/lab/knowledge":
          if (opts.method === "POST") {
            assert.equal(new URL(path, window.location).searchParams.get("name"), opts.body.name);
            docs.push({id:1, title:opts.body.name, count:1});
            return result({count:1});
          }
          return result([...docs,{id:-1,title:"内置 · 测试手册",count:3}]);
        case "/api/v1/lab/knowledge/1":
          assert.equal(opts.method, "DELETE");
          docs.pop();
          return result({removed:1});
        case "/api/v1/lab/knowledge/options":
          if (opts.method === "PUT") generation = JSON.parse(opts.body).generation;
          return result({generation});
        case "/api/v1/lab/knowledge/search": {
          const query = new URL(path, window.location).searchParams.get("q");
          return result(query === "相机过曝" ? [] : [{title:"内置 · 测试手册",part:3,text:"检查断胶位置"}]);
        }
        case "/api/v1/lab/review":return result({boards:["B2","B1"]});
        case "/api/v1/lab/review/compare":return result({answer:{text:"前一轮 NG，后一轮 OK",facts:[],notes:[]}});
        case "/api/v1/lab/profiles":
          if (opts.method === "POST") {
            const draft = JSON.parse(opts.body);
            versions.push({...draft,version:1,id:"trial",active:0});
            return result({version:1});
          }
          return result({versions,defaults:{u6:settings,capacitors:settings}});
        case "/api/v1/annotations/defects":return result({history:[],items:[item],classes:["背景","正常胶路","缺胶","断胶","溢胶","异物粘胶"],colors:[]});
        case "/api/v1/annotations/defects/one":
          Object.assign(item,JSON.parse(opts.body),{revision:1}); return result(item);
        default: throw Error(url);
      }
    }};
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root=createRoot(document.querySelector("main"));
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
    for(const key in globals) if(saved[key]) Object.defineProperty(globalThis,key,saved[key]); else delete globalThis[key];
  });
  const {default:Page} = await vite.ssrLoadModule("/src/vision/ProcessLab.tsx");
  const click = async label => {
    const button=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()===label);
    assert.ok(button,label); await act(async()=>button.click());
  };
  const { App } = await vite.ssrLoadModule("/src/App.tsx");
  for (const hash of ["#knowledge", "#developer?tool=knowledge"]) {
    window.history.replaceState(null, "", hash);
    await act(async () => root.render(createElement(App, { key: hash })));
    await act(async () => { await vite.ssrLoadModule("/src/knowledge/KnowledgePage.tsx"); });
    assert.equal(window.location.hash, "#knowledge");
    assert.equal(document.title, "小智 AI 工艺知识库 · 慧眼涂芯");
    assert.equal(document.querySelector(".developer-tools"), null);
    assert.equal(document.querySelector("h1").textContent, "小智 AI 工艺知识库");
    assert.ok(document.querySelector('a[href="#monitor"]'));
    const logo = document.querySelector("h1 img").src;
    assert.equal(logo, new URL((await vite.ssrLoadModule("/src/assets/xiaozhi-logo.svg")).default, window.location).href);
    assert.equal(document.querySelector('link[rel="icon"]').href, logo);
    assert.match(document.querySelector(".kb-results").textContent, /示例检索/);
    assert.equal(document.querySelector(".kb-hit mark").textContent, "断胶");
    assert.match(document.querySelector(".kb-hit h3").textContent, /测试手册.*第 3 段/);
    assert.equal(document.querySelectorAll(".kb-match").length, 1);
    await click("检索");
    assert.match(document.body.textContent, /检查断胶位置/);
    assert.doesNotMatch(document.querySelector(".kb-results").textContent, /示例检索/);
    await click("相机过曝");
    assert.match(document.querySelector(".kb-voice").textContent, /相机过曝怎么调整？/);
    assert.match(document.querySelector(".kb-empty").textContent, /没有找到/);
    assert.equal(document.querySelector(".kb-match"), null);
    assert.ok(calls.every(url => url.startsWith("/api/v1/lab/knowledge")));
  }
  const picker = document.querySelector('input[type="file"]');
  Object.defineProperty(picker, "files", {value:[new File(["test"],"胶路.md",{type:"text/markdown"})]});
  await act(async () => picker.dispatchEvent(new window.Event("change", {bubbles:true})));
  assert.equal(docs.length, 1);
  assert.deepEqual([...document.querySelectorAll(".kb-summary strong")].map(n=>n.textContent), ["2","4"]);
  window.confirm = () => true;
  await act(async () => document.querySelector('button[aria-label="移除 胶路.md"]').click());
  assert.equal(docs.length, 0);
  await act(async () => document.querySelector('input[type="checkbox"]').click());
  assert.equal(generation, true);
  assert.ok(calls.every(url => url.startsWith("/api/v1/lab/knowledge")));
  for (const [view,btn,expected] of [["review","对比两件","后一轮 OK"],["profiles","保存为新版本","新样本验证"]]) {
    await act(async()=>root.render(createElement(Page,{view})));
    await click(btn);
    assert.ok(document.body.textContent.includes(expected),document.body.textContent);
  }
  assert.deepEqual(versions[0].settings,settings);
  assert.equal(document.querySelector('link[rel="icon"]'), null);
  const { default:Defects }=await vite.ssrLoadModule("/src/annotation/DefectStudio.tsx");
  window.HTMLCanvasElement.prototype.getContext=()=>({clearRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){}});
  let dirty=false;
  await act(async()=>root.render(createElement(Defects,{markDirty:v=>dirty=v})));
  await click("断胶");
  const c=document.querySelector("canvas");
  c.setPointerCapture=()=>{};
  c.getBoundingClientRect=()=>({left:0,top:0,width:500,height:500});
  await act(async()=>{
    for(const type of ["pointerdown","pointerup"]){
      const event = new window.MouseEvent(type,{bubbles:true,button:0,clientX:80,clientY:100});
      Object.defineProperty(event,"isPrimary",{value:true});
      c.dispatchEvent(event);
    }
  });
  assert.equal(dirty,true);
  await click("保存标注");
  assert.equal(item.strokes[0].label,3);
  assert.equal(dirty,false);
  await click("训练与评估");
  assert.match(document.body.textContent,/随机森林/);
  assert.ok(calls.every(url=>/^\/api\/v1\/(lab|annotations)\//.test(url)));
});
