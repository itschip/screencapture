const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const gameviewBundle = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.js'), 'utf8');
const nuiDirectory = path.join(__dirname, '..', '..', '..', 'game', 'nui', 'src');
const nuiModules = new Map(
  ['capture', 'game-media-source'].map((name) => [
    name,
    ts.transpileModule(fs.readFileSync(path.join(nuiDirectory, `${name}.ts`), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText,
  ]),
);

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createNUI({
  missingRenderer = false,
  noLoseContext = false,
  encodingError = false,
  streamError = false,
} = {}) {
  const frames = new Map();
  const canvases = [];
  const renderers = [];
  const uploads = [];
  const errors = [];
  const listeners = new Map();
  let nextFrame = 0;
  const sandbox = {
    Blob,
    FormData,
    console: { error: (...args) => errors.push(args) },
    innerWidth: 2560,
    innerHeight: 1440,
    addEventListener(name, callback) {
      const callbacks = listeners.get(name) ?? [];
      callbacks.push(callback);
      listeners.set(name, callbacks);
    },
    requestAnimationFrame(callback) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    document: {
      createElement(tag) {
        assert.equal(tag, 'canvas');
        const canvas = {
          draws: 0,
          contextLosses: 0,
          removals: 0,
          trackStops: 0,
          getContext(type) {
            assert.equal(type, 'webgl2');
            return gl;
          },
          remove() {
            this.parentNode = null;
            this.removals++;
          },
          toDataURL(type, quality) {
            assert.ok(this.draws >= 3, 'capture must wait for game frames after resize');
            if (encodingError) throw new Error('Encoding failed');
            this.encoded = { type, quality };
            return `data:${type};base64,ZnJhbWU=`;
          },
          toBlob(callback, type, quality) {
            assert.ok(this.draws >= 3, 'capture must wait for game frames after resize');
            this.encoded = { type, quality };
            callback(encodingError ? null : new Blob(['frame'], { type }));
          },
          captureStream(frameRate) {
            assert.ok(this.draws >= 3, 'stream must wait for game frames after resize');
            if (streamError) throw new Error('Stream failed');
            this.frameRate = frameRate;
            return { getTracks: () => [{ stop: () => this.trackStops++ }] };
          },
        };
        const gl = {
          canvas,
          getExtension(name) {
            assert.equal(name, 'WEBGL_lose_context');
            return noLoseContext ? null : { loseContext: () => canvas.contextLosses++ };
          },
        };
        canvases.push(canvas);
        return canvas;
      },
    },
    fetch: async (url, options) => {
      uploads.push({ url, options });
      return { text: async () => 'uploaded' };
    },
  };
  sandbox.window = sandbox;

  if (!missingRenderer) {
    sandbox.CfxGameViewRenderer = class {
      constructor(canvas) {
        this.canvas = canvas;
        this.resizes = [];
        this.destroys = 0;
        renderers.push(this);
        const render = () => {
          canvas.draws++;
          this.frame = sandbox.requestAnimationFrame(render);
        };
        render();
      }
      resize(width, height) {
        this.resizes.push([width, height]);
        this.canvas.width = width;
        this.canvas.height = height;
        this.canvas.draws = 0;
      }
      destroy() {
        assert.ok(!this.canvas.parentNode, 'detach the canvas before native renderer teardown');
        this.destroys++;
        sandbox.cancelAnimationFrame(this.frame);
        if (!noLoseContext) this.canvas.contextLosses++;
      }
    };
  }

  vm.createContext(sandbox);
  function load(code, requireModule) {
    const module = { exports: {} };
    const execute = vm.runInContext(`(function(module, exports, require) { ${code}\n})`, sandbox);
    execute(module, module.exports, requireModule);
    return module.exports;
  }
  const gameview = load(gameviewBundle);
  function loadNUI(name) {
    return load(nuiModules.get(name), (id) => {
      assert.equal(id, '@screencapture/gameview');
      return gameview;
    });
  }

  return {
    gameview,
    loadNUI,
    sandbox,
    canvases,
    renderers,
    uploads,
    errors,
    frames,
    dispatch(name, event) {
      for (const listener of listeners.get(name) ?? []) listener(event);
    },
    async advanceFrames(count = 3) {
      for (let i = 0; i < count; i++) {
        const callbacks = Array.from(frames.values());
        frames.clear();
        callbacks.forEach((callback) => callback());
        await tick();
      }
    },
  };
}

function request(options = {}) {
  return {
    action: 'capture',
    encoding: 'png',
    quality: 0.8,
    uploadToken: 'capture-token',
    serverEndpoint: 'https://capture.test/upload',
    ...options,
  };
}

test('delegates rendering and resizing while preserving idempotent disposal', () => {
  const nui = createNUI();
  const canvas = nui.sandbox.document.createElement('canvas');
  canvas.parentNode = nui.sandbox.document;
  const view = nui.gameview.createGameView(canvas);
  assert.equal(view.canvas, canvas);
  assert.equal(view.gl, canvas.getContext('webgl2'));
  assert.equal(view.disposed, false);
  view.resize(1280, 720);
  assert.deepEqual(nui.renderers[0].resizes, [[1280, 720]]);
  view.dispose();
  view.dispose();
  view.resize(640, 360);
  assert.equal(view.disposed, true);
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.renderers[0].resizes.length, 1);
  assert.equal(canvas.contextLosses, 1);
  assert.equal(canvas.removals, 1);
  assert.equal(nui.frames.size, 0);
});

test('still stops rendering and removes the canvas without WEBGL_lose_context', () => {
  const nui = createNUI({ noLoseContext: true });
  const canvas = nui.sandbox.document.createElement('canvas');
  nui.gameview.createGameView(canvas).dispose();
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(canvas.contextLosses, 0);
  assert.equal(canvas.removals, 1);
  assert.equal(nui.frames.size, 0);
});

test('rejects clients missing the injected renderer without requesting a WebGL context', () => {
  const nui = createNUI({ missingRenderer: true });
  const canvas = { getContext: () => assert.fail('must check helper availability first') };
  assert.throws(() => nui.gameview.createGameView(canvas), /update your FiveM client/);
});

test('stops the renderer if its WebGL 2 context cannot be retrieved', () => {
  const nui = createNUI();
  const canvas = nui.sandbox.document.createElement('canvas');
  canvas.parentNode = nui.sandbox.document;
  canvas.getContext = () => null;
  assert.throws(() => nui.gameview.createGameView(canvas), /Failed to acquire the game view WebGL 2 context/);
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.frames.size, 0);
});

test('captures consecutive NUI screenshots with fresh frames, size limits, and unchanged callback payloads', async () => {
  const nui = createNUI();
  const { Capture } = nui.loadNUI('capture');
  const capture = new Capture();
  for (const encoding of ['png', 'webp']) {
    const pending = capture.captureScreen(
      request({ encoding, callbackUrl: 'https://capture.test/callback', correlationId: encoding }),
    );
    const canvas = nui.canvases.at(-1);
    assert.equal(canvas.width, 1920);
    assert.equal(canvas.height, 1080);
    await nui.advanceFrames(2);
    assert.equal(canvas.encoded, undefined);
    await nui.advanceFrames(1);
    await pending;
    assert.deepEqual(canvas.encoded, { type: `image/${encoding}`, quality: 0.8 });
    assert.equal(canvas.contextLosses, 1);
    assert.equal(nui.frames.size, 0);
    assert.deepEqual(JSON.parse(nui.uploads.at(-1).options.body), {
      data: `data:image/${encoding};base64,ZnJhbWU=`,
      id: encoding,
      uploadToken: 'capture-token',
    });
  }
});

test('preserves NUI multipart screenshot uploads', async () => {
  const nui = createNUI();
  const { Capture } = nui.loadNUI('capture');
  const pending = new Capture().captureScreen(request());
  await nui.advanceFrames();
  await pending;
  const upload = nui.uploads[0];
  assert.equal(upload.url, 'https://capture.test/upload/capture-token');
  const image = upload.options.body.get('file');
  assert.equal(image.type, 'image/png');
  assert.equal(await image.text(), 'frame');
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.canvases[0].contextLosses, 1);
});

for (const callbackUrl of [undefined, 'https://capture.test/callback']) {
  test(`releases screenshot resources after ${callbackUrl ? 'data URL' : 'blob'} encoding fails`, async () => {
    const nui = createNUI({ encodingError: true });
    const { Capture } = nui.loadNUI('capture');
    const pending = new Capture().captureScreen(request({ callbackUrl }));
    const rejected = assert.rejects(pending);
    await nui.advanceFrames();
    await rejected;
    assert.equal(nui.renderers[0].destroys, 1);
    assert.equal(nui.canvases[0].contextLosses, 1);
    assert.equal(nui.frames.size, 0);
    assert.equal(nui.uploads.length, 0);
  });
}

test('the NUI request queue recovers after an unsupported-client error', async () => {
  const nui = createNUI();
  const { Capture } = nui.loadNUI('capture');
  new Capture().start();
  const nativeRenderer = nui.sandbox.CfxGameViewRenderer;
  delete nui.sandbox.CfxGameViewRenderer;
  nui.dispatch('message', { data: request() });
  await tick();
  assert.equal(nui.errors.length, 1);
  assert.match(nui.errors[0][1].message, /update your FiveM client/);
  nui.sandbox.CfxGameViewRenderer = nativeRenderer;
  nui.dispatch('message', { data: request() });
  nui.dispatch('message', { data: request() });
  await tick();
  assert.equal(nui.renderers.length, 1);
  await nui.advanceFrames();
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.renderers.length, 2);
  await nui.advanceFrames();
  assert.equal(nui.renderers[1].destroys, 1);
  assert.equal(nui.uploads.length, 2);
  assert.equal(nui.frames.size, 0);
});

test('video/live media sources wait for frames, resize, stop tracks, and can restart', async () => {
  const nui = createNUI();
  const { GameMediaSource } = nui.loadNUI('game-media-source');
  const source = new GameMediaSource();
  const pending = source.start({ maxWidth: 1280, maxHeight: 720, frameRate: 24 });
  assert.equal(source.active, false);
  await nui.advanceFrames(2);
  assert.equal(nui.canvases[0].frameRate, undefined);
  await nui.advanceFrames(1);
  const stream = await pending;
  assert.equal(source.active, true);
  assert.equal(stream.getTracks().length, 1);
  assert.equal(nui.canvases[0].frameRate, 24);
  nui.sandbox.innerWidth = 800;
  nui.sandbox.innerHeight = 600;
  source.resize();
  assert.equal(nui.canvases[0].width, 800);
  assert.equal(nui.canvases[0].height, 600);
  await assert.rejects(source.start(), /already active/);
  source.stop();
  source.stop();
  assert.equal(source.active, false);
  assert.equal(nui.canvases[0].trackStops, 1);
  assert.equal(nui.canvases[0].contextLosses, 1);
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.frames.size, 0);
  const restarted = source.start();
  await nui.advanceFrames();
  await restarted;
  assert.equal(nui.canvases[1].frameRate, 30);
  source.stop();
  assert.equal(nui.canvases[1].trackStops, 1);
  assert.equal(nui.canvases[1].contextLosses, 1);
  assert.equal(nui.frames.size, 0);
});

test('stopping during video/live startup cancels capture and releases the native renderer', async () => {
  const nui = createNUI();
  const { GameMediaSource } = nui.loadNUI('game-media-source');
  const source = new GameMediaSource();
  const pending = source.start();
  const rejected = assert.rejects(pending, /startup was cancelled/);
  source.stop();
  await nui.advanceFrames();
  await rejected;
  assert.equal(source.active, false);
  assert.equal(nui.canvases[0].frameRate, undefined);
  assert.equal(nui.canvases[0].contextLosses, 1);
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.frames.size, 0);
});

test('releases video/live renderer resources if captureStream fails', async () => {
  const nui = createNUI({ streamError: true });
  const { GameMediaSource } = nui.loadNUI('game-media-source');
  const source = new GameMediaSource();
  const pending = source.start();
  const rejected = assert.rejects(pending, /Stream failed/);
  await nui.advanceFrames();
  await rejected;
  assert.equal(source.active, false);
  assert.equal(nui.canvases[0].contextLosses, 1);
  assert.equal(nui.renderers[0].destroys, 1);
  assert.equal(nui.frames.size, 0);
});
