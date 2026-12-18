declare module "butterchurn" {
  export default class Butterchurn {
    static createVisualizer(
      context: BaseAudioContext,
      canvas: HTMLCanvasElement,
      options: { width: number; height: number; pixelRatio: number; onlyUseWASM: true },
    ): {
      connectAudio(node: AudioNode): void;
      loadPreset(preset: object, blendTime: number): Promise<void>;
      setRendererSize(width: number, height: number): void;
      render(options?: {
        audioLevels: {
          timeByteArray: Uint8Array;
          timeByteArrayL: Uint8Array;
          timeByteArrayR: Uint8Array;
        };
      }): void;
      loseGLContext(): void;
    };
  }
}

declare module "butterchurn-presets/dist/*.js" {
  const presets: { default: Record<string, object> };
  export default presets;
}
