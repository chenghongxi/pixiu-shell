import type { ReactElement } from "react";
import { Tooltip } from "radix-ui";

export function Hint({ text, children, side = "top" }: {
  text: string;
  children: ReactElement;
  side?: "top" | "left";
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="ui-hint" side={side} sideOffset={6} collisionPadding={10}>
          {text}
          <Tooltip.Arrow />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
