import type { TimedGesture } from "../scene/xiaozhiGestures";

type Reaction = { gesture: TimedGesture; text: string };

const audience = /^(?:和|跟|给|向|对|为)?(?:在场的?|台下的?|现场的?|今天的?)?(?:各位|所有|全体)?(?:评委老师们?|评委们?|老师们?|观众朋友们?|观众们?|来宾们?|大家|我们|同学们?|我)/;
const wave = /^(?:挥(?:挥|个|一挥|一下)?手|招(?:招|个|一招|一下)?手)(?:致意|问好|打(?:个|声)?招呼)?$/;
const greeting = /^(?:你好(?:小[智志知])?|您好|嗨|哈[啰喽罗]|早上好|上午好|下午好|打(?:个|声|一下)?招呼|问(?:个|声)?好|说(?:声|个)?你好|致意|欢迎)$/;
const projectIntro = /^(?:简单|简要)?介绍(?:一下|下|介绍)?(?:这个|我们的|咱们的)?(?:项目|慧眼涂芯(?:项目|工作站|数字孪生工作站)?)$/;

// Match complete utterances only. A report or a question containing a word
// like “成功” must still reach the production assistant.
export function matchXiaozhiReaction(text: string): Reaction | undefined {
  const phrase = text.normalize("NFKC").replace(/[\s\p{P}]/gu, "")
    .replace(/^(?:你好小[智志知]|小[智志知])(?=.)/, "")
    .replace(/^(?:你能不能|能不能|你会|可不可以|你可以|可以|麻烦|请|你(?!(?:好|们好)))(?:你|帮我|给我)?/, "")
    .replace(/(?:一下子?|一个|一次|好吗|好不好|可以吗|吧|呀|啦|哦|啊|呢|了)+$/, "");
  const addressed = phrase.replace(/^(?:欢迎|谢谢|感谢)(?:一下)?/, "");
  const hasAudience = audience.test(addressed);
  const action = phrase.replace(audience, "").replace(/^(?:请|来个|来一个)/, "");
  const request = action.replace(/(?:吗|么)$/, "");
  const toAudience = hasAudience && !addressed.replace(audience, "");
  if (projectIntro.test(request.replace(/^开始/, "").replace(audience, ""))) {
    const hello = /评委/.test(phrase) ? "各位评委老师好！" : "大家好！";
    return {
      gesture: "wave",
      text: hello + "我是小智，欢迎来到慧眼涂芯数字孪生工作站。机器人给电路板点胶后，相机会在固化前检查胶路。您可以在主屏实时查看生产过程，也可以让我查询质检结果。",
    };
  }
  if (greeting.test(request) || wave.test(request) || (hasAudience && /^(?:好|你们好)$/.test(action))
    || (toAudience && phrase.startsWith("欢迎"))) {
    const hello = /评委/.test(phrase) ? "各位评委老师好！" : hasAudience ? "大家好！" : "你好！";
    return { gesture: "wave", text: hello + "我是小智，欢迎来到慧眼涂芯工作站。" };
  }
  if (/^(?:再见|拜拜|回头见|说(?:声)?再见|挥手告别|道别)$/.test(action)) {
    return { gesture: "wave", text: "再见，期待下次见面！" };
  }
  if (/^(?:鞠(?:个|一)?躬(?:致谢)?|致谢|行个?礼)$/.test(request) || (toAudience && /^(?:谢谢|感谢)/.test(phrase))) {
    return { gesture: "bow", text: "感谢各位的关注！" };
  }
  if (/^(?:谢谢(?:你|小智)?|辛苦(?:你)?|多谢|感谢你)$/.test(phrase)) {
    return { gesture: "bow", text: "不客气，很高兴能帮到你！" };
  }
  if (/^(?:鼓(?:鼓|个|一下)?掌|拍(?:拍|个|一拍)?手|来点掌声|掌声鼓励)$/.test(request)) {
    return { gesture: "clap", text: "把掌声送给大家！" };
  }
  if (/^(?:庆祝|欢呼|开心|笑一笑|笑笑|太棒|真棒|真厉害|好样的|做得好|表现不错|太好|成功|加油)$/.test(action)) {
    return { gesture: "cheer", text: "太棒了，一起加油！" };
  }
  if (/^点(?:点|个|一下|一点)?头$/.test(request) || /^(?:没错|对的|说得对|做得对|同意|明白|收到)$/.test(action)) {
    return { gesture: "nod", text: "好的，收到！" };
  }
  if (/^摇(?:摇|个|一下|一摇)?头$/.test(request)) return { gesture: "shake", text: "我会摇头。" };
  if (/^(?:不对|错|说错|不同意|不是这样)$/.test(action)) {
    return { gesture: "shake", text: "明白了，请告诉我哪里需要更正。" };
  }
}
