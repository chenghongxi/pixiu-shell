import { ChevronRight } from "lucide-react";

export function GroupPath({ path }: { path: string }) {
  const segments = path.split("/").filter(Boolean);
  if (!segments.length)
    return <span className="workspace-group-path__empty">未分组</span>;
  return (
    <span className="workspace-group-path" title={path}>
      {segments.map((segment, index) => (
        <span
          key={`${segment}-${index}`}
          className="workspace-group-path__segment"
          data-current={index === segments.length - 1 || undefined}
        >
          {index ? <ChevronRight aria-hidden="true" /> : null}
          <span>{segment}</span>
        </span>
      ))}
    </span>
  );
}
