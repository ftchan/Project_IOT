import type { LucideIcon } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";

type Option = {
  value: string;
  label: string;
  tag?: string;
  detail?: string;
  thumbnail?: string;
};

type Props = {
  id?: string;
  label: string;
  value: string;
  options: Option[];
  icon?: LucideIcon;
  disabled?: boolean;
  onChange?(value: string): void;
};

export function LensSelect({ id, label, value, options, icon: Icon, disabled, onChange }: Props) {
  const current = options.find(option => option.value === value);
  return <Select value={value} disabled={disabled} onValueChange={onChange}>
    <SelectTrigger className="lens-select" id={id} aria-label={label} title={current?.label}>
      {Icon && <Icon aria-hidden="true" size={16} />}
      <SelectValue>
        <span className="lens-select-text">{current?.label ?? "请重新选择"}</span>
        {current?.tag && <span className="lens-select-tag">{current.tag}</span>}
      </SelectValue>
    </SelectTrigger>
    <SelectContent className="lens-select-menu" collisionPadding={10} sideOffset={3} aria-label={label}>
      {options.map(option => <SelectItem key={option.value} value={option.value} textValue={option.label}>
        {option.thumbnail && <img src={option.thumbnail} alt="" loading="lazy" />}
        <span className="lens-option">
          <span>{option.label}</span>
          {option.detail && <span className="lens-option-detail">{option.detail}</span>}
        </span>
        {option.tag && <span className="lens-select-tag">{option.tag}</span>}
      </SelectItem>)}
    </SelectContent>
  </Select>;
}
