declare class CfxGameViewRenderer {
  constructor(canvas: HTMLCanvasElement);
  resize(width: number, height: number): void;
  destroy(): void;
}

export function createGameView(canvas: HTMLCanvasElement) {
  if (typeof CfxGameViewRenderer === 'undefined') {
    throw new Error('CfxGameViewRenderer is unavailable; update your FiveM client.');
  }

  const renderer = new CfxGameViewRenderer(canvas);
  function destroyRenderer() {
    // Some FiveM clients throw in destroy() if the canvas still has a parent.
    canvas.remove();
    renderer.destroy();
  }

  const gl = canvas.getContext('webgl2');
  if (!gl) {
    destroyRenderer();
    throw new Error('Failed to acquire the game view WebGL 2 context');
  }

  const gameView = {
    canvas,
    gl,
    disposed: false,
    resize: (width: number, height: number) => {
      if (gameView.disposed) return;
      renderer.resize(width, height);
    },
    dispose: () => {
      if (gameView.disposed) return;
      gameView.disposed = true;
      destroyRenderer();
    },
  };

  return gameView;
}
