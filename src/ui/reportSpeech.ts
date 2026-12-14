const historyKey = "iot.quality.speech";

export function alreadySpoken(id: string) {
  try { return (localStorage.getItem(historyKey) ?? "").split(",").includes(id); }
  catch { return false; }
}

export function rememberSpeech(id: string) {
  try {
    const recent = (localStorage.getItem(historyKey) ?? "").split(",").filter(item => item && item !== id);
    localStorage.setItem(historyKey, [...recent.slice(-95), id].join(","));
  } catch { /* Local event tracking still works without storage. */ }
}
