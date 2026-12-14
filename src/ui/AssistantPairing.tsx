import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { AssistantLink } from "./assistantLink";

const outputs = [["display", "仅语音副屏"], ["main", "仅主屏"], ["both", "两端播报"]] as const;

export function AssistantPairing({ link, close }: { link: AssistantLink; close(): void }) {
  const [addresses, setAddresses] = useState<string[]>();
  const [problem, setProblem] = useState("");
  const { lan, connected, lanStatus, changeLan } = link;
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/v1/assistant/addresses", { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      setAddresses((await response.json()).addresses);
    }).catch(() => {
      if (!controller.signal.aborted) setProblem("请检查工作站服务，并用 127.0.0.1 打开主屏。");
    });
    return () => controller.abort();
  }, []);
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="gap-5 max-h-[90vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>局域网双屏</DialogTitle>
        <DialogDescription>首台副屏负责语音，其余静音查看。内网设备打开地址即可连接，也可直接管理工艺知识库。请仅在可信内网使用。</DialogDescription>
      </DialogHeader>
      {problem && <p role="alert">{problem}</p>}
      {addresses?.length === 0 && <p className="text-sm">当前没有可用的内网地址。请检查网络，并在主机运行
        <code className="block my-2 bg-muted p-2">npm run build &amp;&amp; npm run start:lan</code>
        使用 127.0.0.1 打开主屏。</p>}
      {Boolean(addresses?.length) && <div className="grid gap-2 text-sm">
        <p>在另一台电脑打开同一网段的地址</p>
        {addresses?.map(url => <code key={url} className="select-all break-all bg-muted p-2">{url}</code>)}
      </div>}
      {lan && <>
        <div role="status" className="grid gap-1 text-sm">
          <strong>{connected ? `已连接 ${lanStatus.screens?.length ?? 1} 台副屏` : lanStatus.message}</strong>
          {lanStatus.screens?.map(screen => <div key={screen.id} className="flex items-center justify-between gap-2">
            <span className="mr-auto break-all">{screen.address} · {screen.id.slice(0, 6)}</span>
            {screen.voice ? <strong>语音副屏</strong> :
              <Button variant="outline" size="sm" onClick={() => link.manage({ control: "voice", id: screen.id })}>设为语音副屏</Button>}
            <Button variant="ghost" size="sm" onClick={() => link.manage({ control: "disconnect", id: screen.id })}>断开连接</Button>
          </div>)}
        </div>
        <fieldset className="grid gap-2 text-sm">
          <legend className="mb-2">产线播报位置</legend>
          <div className="flex flex-wrap gap-2">{outputs.map(([id, label]) =>
            <Button key={id} aria-pressed={link.output === id} variant={link.output === id ? "default" : "outline"}
              onClick={() => link.setOutput(id)}>{label}</Button>)}
            <Button variant="secondary" disabled={link.busy || !link.testReport.current}
              onClick={() => link.testReport.current?.()}>测试播报</Button>
          </div>
          <p className="text-muted-foreground">语音副屏离线后，由最早连接的在线副屏接管。全部离线时由主屏接管。</p>
        </fieldset>
      </>}
      <DialogFooter>
        <Button variant={lan ? "outline" : "default"} onClick={() => changeLan(!lan)}>
          {lan ? "关闭局域网双屏" : "开启局域网双屏"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
