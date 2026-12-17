import type { LayerSummary } from './prod-image-rules.mjs';

export declare function sharedLayerCount(base: readonly string[], own: readonly string[]): number;
export declare function readImageLayers(options: {
  image: string;
  role: string;
  skip: number;
  prefix: string;
}): Promise<LayerSummary[]>;
