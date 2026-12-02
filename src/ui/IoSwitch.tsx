import { Button } from "./common";
import "./io-switch.css";

export function IoSwitch({ label, description, enabled, disabled, onChange }: {
  label: string;
  description?: string;
  enabled: boolean;
  disabled?: boolean;
  onChange(enabled: boolean): void;
}) {
  return <Button role="switch" tone="plain" className="io-switch" aria-label={label}
    aria-describedby={description} aria-checked={enabled} disabled={disabled} onClick={() => onChange(!enabled)}>
    <span className="io-switch-track" aria-hidden="true"><span /></span>
    <span className="io-switch-state" aria-hidden="true">{enabled ? "开" : "关"}</span>
  </Button>;
}
