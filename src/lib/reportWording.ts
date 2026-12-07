// Older turns can contain source descriptions that current reports omit.
export function productionReportWording(text: string) {
  return text
    .replace(/(?:相机)?未取得可用的实拍照片，也没有对应(?:预设图|样图)[。；，]?/g, "暂无可用检测图像。")
    .replace(/未取得可用的实拍照片/g, "暂无可用检测图像")
    .replace(/(?:相机未取得现场照片|(?:并非|不是|没有|未取得|非|无|未)(?:现场)?实拍(?:照片)?|非现场(?:拍摄|照片)|未在现场拍摄|未拍摄现场照片|未取得现场照片)[。；，]?/g, "")
    .replace(/(?:来自(?:仿真|模拟)|(?:仿真|模拟)(?:来源的?|模式下)|仿真|模拟(?!量))/g, "")
    .replace(/(?:预设(?:样图|图(?:片|像)?|照片)|样图)(结果|检测|报告)?/g,
      (_, suffix?: string) => suffix === "结果" ? "图像检测结果" : suffix === "报告" ? "图像检测报告" : suffix === "检测" ? "图像检测" : "图像")
    .replace(/预设(结果|判定)/g, (_, suffix: string) => suffix === "结果" ? "检测结果" : "判定")
    .trimStart();
}
