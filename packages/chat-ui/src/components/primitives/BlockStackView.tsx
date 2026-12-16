import { BLOCK_REGISTRY } from '@components/rows/markdown/block-registry';
import type { StackLayout } from '@core/compose';
import type { Measured } from '@core/define';
import type { BlockLeafLayout } from '@core/layout/layout-types';
import { For } from 'solid-js';
import { Dynamic } from 'solid-js/web';

function BlockLeafRender(props: { node: Measured<BlockLeafLayout> }) {
  const def = BLOCK_REGISTRY[props.node.layout.kind];
  if (!def) return null;
  // oxlint-disable-next-line typescript/no-explicit-any -- registry boundary
  return <Dynamic component={def.Render} node={props.node as any} />;
}

export type BlockStackViewProps = {
  node: Measured<StackLayout>;
};

export function BlockStackView(props: BlockStackViewProps) {
  const placed = () => props.node.layout.placed;
  // Tables read layout reactively. Prose and code can snapshot it on mount,
  // so they need to remount when their layout changes.
  const keys = () =>
    placed().map((entry) =>
      (entry.child.layout as BlockLeafLayout).kind === 'table' ? entry.id : entry
    );
  return (
    <div style={{ position: 'relative', height: `${props.node.height}px`, width: '100%' }}>
      <For each={keys()}>
        {(key, index) => {
          const entry = () => (typeof key === 'string' ? placed()[index()] : key);
          return (
            <div
              style={{
                position: 'absolute',
                top: `${entry().top}px`,
                left: 0,
                right: 0,
                height: `${entry().child.height}px`,
              }}
            >
              <BlockLeafRender node={entry().child as Measured<BlockLeafLayout>} />
            </div>
          );
        }}
      </For>
    </div>
  );
}
