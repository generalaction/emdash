import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { cx } from '@styles/utilities/cx';
import * as React from 'react';
import * as styles from './switch.css';
import type { SwitchVariants } from './switch.css';

export interface SwitchProps extends Omit<SwitchPrimitive.Root.Props, 'className'> {
  className?: string;
  size?: SwitchVariants['size'];
}

function hasShortcutModifier(event: React.KeyboardEvent): boolean {
  return event.metaKey || event.ctrlKey || event.altKey;
}

function isActivationKey(key: string): key is 'Enter' | ' ' {
  return key === 'Enter' || key === ' ';
}

const Switch = React.forwardRef<HTMLSpanElement, SwitchProps>(function Switch(
  { className, size = 'base', onKeyDown, onKeyUp, ...props },
  ref
) {
  // Whether each key's current press began on this switch and has stayed free of modifiers.
  const plainPress = React.useRef({ Enter: false, ' ': false });

  return (
    <SwitchPrimitive.Root
      ref={ref}
      data-slot="switch"
      data-size={size}
      className={cx(styles.switchRoot({ size }), className)}
      // Modifier+Enter/Space belongs to shortcuts such as `app.confirm`. base-ui toggles Enter on
      // keydown (repeats included) and Space on keyup without checking modifiers, and the modifier
      // may be released first, so only presses that began unmodified may reach its handlers.
      onKeyDown={(event) => {
        if (isActivationKey(event.key)) {
          const modified = hasShortcutModifier(event);
          const plain = !modified && (!event.repeat || plainPress.current[event.key]);
          plainPress.current[event.key] = plain;
          if (!plain) {
            event.preventBaseUIHandler?.();
            // The skipped handler would have kept an unmodified Space repeat from scrolling.
            if (!modified) event.preventDefault();
          }
        }
        onKeyDown?.(event);
      }}
      onKeyUp={(event) => {
        if (isActivationKey(event.key)) {
          if (hasShortcutModifier(event) || !plainPress.current[event.key]) {
            event.preventBaseUIHandler?.();
          }
          plainPress.current[event.key] = false;
        }
        onKeyUp?.(event);
      }}
      {...props}
    >
      <SwitchPrimitive.Thumb className={styles.switchThumb} />
    </SwitchPrimitive.Root>
  );
});

export { Switch };
