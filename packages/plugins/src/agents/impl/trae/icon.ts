import type { PluginIconAsset } from '@emdash/shared/plugins';

export const icon: PluginIconAsset = {
  kind: 'svg',
  alt: 'Trae Agent CLI',
  variants: [
    {
      minSize: 0,
      light: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 640"><path fill="#32F08C" fill-rule="evenodd" d="M0 91h640v457H91v-92H0zm91 91v274h458V182zm164 72 64 64-64 64-64-64zm183 0 64 64-64 64-64-64z"/></svg>`,
    },
  ],
};
