import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "vite";

let vite, match, duration;
before(async () => {
  vite = await createServer({
    configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  ({ matchXiaozhiReaction: match } = await vite.ssrLoadModule("/src/ui/xiaozhiReactions.ts"));
  ({ gestureDuration: duration } = await vite.ssrLoadModule("/src/scene/xiaozhiGestures.ts"));
});
after(() => vite?.close());

test("spoken social cues and direct requests produce a timed gesture and a local reply", () => {
  for (const [gesture, phrases] of Object.entries({
    wave: ["你好", "你好，小智！", "向各位评委老师问好", "跟大家打声招呼吧", "小智，请挥挥手", "再见",
      "欢迎一下各位评委", "向大家挥手致意", "跟现场的各位评委老师们挥手打个招呼"],
    nod: ["点一下头", "能不能点点头？", "你说得对"],
    shake: ["摇摇头", "小智，不对", "我不同意"],
    cheer: ["小智，你真棒！", "小志你真棒", "庆祝一下", "太好了！"],
    clap: ["请鼓掌", "给大家鼓鼓掌吧", "小智，拍拍手"],
    bow: ["谢谢你", "辛苦了", "请向评委鞠个躬", "感谢各位评委老师", "请鞠躬致谢"],
  })) {
    for (const phrase of phrases) {
      const reply = match(phrase);
      assert.equal(reply?.gesture, gesture, phrase);
      assert.ok(Number.isFinite(duration[gesture]));
      assert.ok(reply.text.length > 0);
    }
  }
  assert.match(match("小智，向台下的评委老师打个招呼吧！").text, /评委老师好/);
});

test("a complete project introduction request greets the audience and describes the local workstation", () => {
  for (const phrase of ["介绍一下这个项目", "向评委介绍一下我们的项目", "介绍慧眼涂芯", "小智，开始为评委介绍我们的项目。",
    "你好小智，请给大家简单介绍下慧眼涂芯工作站吧", "能不能介绍一下慧眼涂芯数字孪生工作站？"]) {
    const reply = match(phrase);
    assert.equal(reply?.gesture, "wave", phrase);
    assert.match(reply.text, /慧眼涂芯数字孪生工作站.*点胶.*固化前.*质检/);
    assert.equal(reply.text.startsWith("各位评委老师好"), phrase.includes("评委"));
  }
});

test("negations, production questions and workbench commands stay with the existing router", () => {
  for (const phrase of ["请不要挥手", "别点头", "不鼓掌", "谢谢，打开轨迹点云", "分析当前工件",
    "别介绍这个项目", "请不要向评委介绍我们的项目", "介绍一下这个项目今天的合格率", "介绍慧眼涂芯的质检结果",
    "小智，介绍一下刚才的点胶过程", "介绍项目并打开视觉质检", "项目介绍完了吗",
    "刚才的质检成功了吗？", "你同意吗？", "为什么不合格", "今天的成功率是多少", "打开语音回复", ""]) {
    assert.equal(match(phrase), undefined, phrase);
  }
});
