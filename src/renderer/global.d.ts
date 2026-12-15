/// <reference types="vite/client" />
import type { GeoramaApi, GeoramaTestApi, ViewerApi } from '../shared/ipc';

declare global {
  interface Window {
    georama: GeoramaApi;
    georamaViewer: ViewerApi;
    georamaTest?: GeoramaTestApi;
    __labelCacheProof?: unknown;
    __symbolCacheProof?: unknown;
  }
}

export {};
