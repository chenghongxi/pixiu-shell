import {
  useEffect,
  useEffectEvent,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";

export function MysqlTreeBranch({
  label,
  depth,
  icon,
  selected,
  reveal = "",
  defaultOpen = false,
  count,
  ariaLabel,
  onSelect,
  onExpand,
  children,
}: {
  label: string;
  depth: number;
  icon: ReactNode;
  selected: boolean;
  reveal?: string;
  defaultOpen?: boolean;
  count?: string;
  ariaLabel?: string;
  onSelect: () => void;
  onExpand?: () => void;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultOpen || !!reveal);
  const load = useEffectEvent(() => onExpand?.());
  useEffect(() => {
    if (expanded) load();
  }, [expanded]);
  useEffect(() => {
    if (!reveal) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) setExpanded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [reveal]);
  return (
    <details
      className="host-group"
      data-depth={depth}
      style={{ "--resource-depth": depth } as CSSProperties}
      open={expanded}
    >
      <summary
        title={label}
        role={ariaLabel ? "button" : undefined}
        aria-label={ariaLabel}
        aria-expanded={ariaLabel ? expanded : undefined}
        aria-current={selected ? "page" : undefined}
        onClick={(event) => {
          // Ignore clicks bubbling from a context-menu portal.
          if (!event.currentTarget.contains(event.target as Node)) return;
          event.preventDefault();
          setExpanded(true);
          onSelect();
        }}
      >
        <button
          type="button"
          title={`${expanded ? "收起" : "展开"} ${label}`}
          aria-label={`${expanded ? "收起" : "展开"} ${label}`}
          aria-expanded={expanded}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setExpanded(!expanded);
          }}
        >
          <ChevronDown />
        </button>
        {icon}
        <span>{ariaLabel ? <strong>{label}</strong> : label}</span>
        {count !== undefined ? <small>{count}</small> : null}
      </summary>
      <div className="host-group-children">{children}</div>
    </details>
  );
}
