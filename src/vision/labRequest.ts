export async function labRequest<T>(path: string, method = "GET", body?: File | object): Promise<T> {
  const response = await fetch("/api/v1/" + path, { method, cache: "no-store",
    body: body instanceof File ? body : body ? JSON.stringify(body) : undefined,
    headers: body instanceof File ? { "Content-Type": body.type || (/\.png$/i.test(body.name) ? "image/png" : "image/jpeg") }
      : body ? { "Content-Type": "application/json" } : undefined });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(typeof result?.detail === "string" ? result.detail
    : response.status === 422 ? "检查参数范围、胶宽上下限及标注内容。" : "无法读取实验服务，请刷新后重试。");
  return result;
}

export function downloadJson(filename: string, data: object) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
