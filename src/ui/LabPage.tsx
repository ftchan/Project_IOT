import { useId, type ReactNode } from "react";
import { developerTools, type DeveloperTool } from "./common";

export function LabPage({ tool, className = "", actions, children }: {
  tool: DeveloperTool;
  className?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const heading = useId();
  const { label, description } = developerTools.find(item => item.id === tool)!;
  return <section className={"vision-workbench " + className} aria-labelledby={heading}>
    <header className="vision-title">
      <div className="vision-title-copy">
        <h1 id={heading}>{label}</h1>
        <p className="developer-page-desc">{description}</p>
      </div>
      {actions}
    </header>
    {children}
  </section>;
}
