import { X } from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { PhotoViewer, type InspectionPhoto } from "./PhotoPreview";
import type { VisionRecordSelection } from "./VisionResults";

const Details = lazy(() => import("./VisionResults").then(module => ({ default: module.VisionRecordDetails })));

export function VisionRecordDialog({ record, trigger, onOpenChange, restoreFocus }: {
  record: VisionRecordSelection | null;
  trigger?: ReactElement;
  onOpenChange(open: boolean): void;
  restoreFocus?(): void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const photoTrigger = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<{ recordId: string; photo: InspectionPhoto; closing: boolean } | null>(null);
  const activePreview = preview && preview.recordId === record?.id ? preview : null;

  useLayoutEffect(() => {
    if (activePreview) return;
    const trigger = photoTrigger.current;
    photoTrigger.current = null;
    if (record && trigger?.isConnected) trigger.focus({ preventScroll: true });
    if (preview) setPreview(null);
  }, [activePreview, preview, record]);

  function closePreview() {
    setPreview(current => current && !current.closing ? { ...current, closing: true } : current);
  }

  return <Dialog open={record !== null} onOpenChange={onOpenChange}>
    {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
    <DialogContent className="vision-record-dialog" showCloseButton={false} aria-describedby={undefined}
      style={{ pointerEvents: "none" }}
      onEscapeKeyDown={event => {
        if (!activePreview) return;
        event.preventDefault();
        closePreview();
      }}
      onOpenAutoFocus={event => {
        if (!title.current) return;
        event.preventDefault();
        title.current.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={restoreFocus ? event => {
        event.preventDefault();
        restoreFocus();
      } : undefined}>
      <div className="vision-record-frame shadow-lg" inert={Boolean(activePreview)}>
        <DialogHeader className="vision-record-header">
          <DialogTitle ref={title} tabIndex={-1}>质检记录</DialogTitle>
          <DialogClose className="vision-record-close" aria-label="关闭质检记录"><X size={20} aria-hidden="true" /></DialogClose>
        </DialogHeader>
        <div className="vision-record-scroll">
          {record && <Suspense fallback={<p className="muted" role="status">正在加载记录…</p>}>
            <Details key={record.id} record={record} onPreview={(photo, button) => {
              photoTrigger.current = button;
              setPreview({ recordId: record.id, photo, closing: false });
            }} />
          </Suspense>}
        </div>
      </div>
      {activePreview && <PhotoViewer {...activePreview.photo} closing={activePreview.closing}
        onClose={closePreview} onClosed={() => setPreview(null)} />}
    </DialogContent>
  </Dialog>;
}
