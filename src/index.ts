import type { UnicornSceneOptions, UnicornStudioScene, UnicornStudioSDK } from './types.js';

export * from './types.js';

// One load per SDK per page: the bundled one, and each sdkUrl.
let bundled: Promise<UnicornStudioSDK> | undefined;
const loads = new Map<string, Promise<UnicornStudioSDK>>();

// The HTML embed snippet leaves a `{ isInitialized }` stub on the global while its script loads.
const loadedSdk = () => {
  const sdk = (window as { UnicornStudio?: UnicornStudioSDK }).UnicornStudio;
  return sdk?.addScene ? sdk : null;
};

/**
 * Resolves the SDK that ships in this package, which the app's bundler splits into its own
 * chunk. Given a `url`, loads that script instead, reusing a `window.UnicornStudio` already
 * on the page.
 */
export function loadSdk(url?: string): Promise<UnicornStudioSDK> {
  if (!url) return (bundled ??= import('../sdk/unicornStudio.js') as unknown as Promise<UnicornStudioSDK>);

  const sdk = loadedSdk();
  if (sdk) return Promise.resolve(sdk);

  let load = loads.get(url);
  if (!load) {
    load = new Promise<UnicornStudioSDK>((resolve, reject) => {
      const fail = () => {
        loads.delete(url);
        reject(new Error(`Failed to load the Unicorn Studio SDK from ${url}`));
      };
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => {
        const sdk = loadedSdk();
        if (sdk) resolve(sdk);
        else fail();
      };
      script.onerror = fail;
      document.head.appendChild(script);
    });
    loads.set(url, load);
  }
  return load;
}

// Options a live scene can't take a new value for: changing one recreates the scene.
const INIT_OPTIONS = [
  'projectId',
  'jsonFilePath',
  'sdkUrl',
  'scale',
  'dpi',
  'fps',
  'lazyLoad',
  'production',
  'fixed',
  'altText',
  'ariaLabel',
] as const;

export interface UnicornSceneHandle {
  /** The live scene, or `null` while it loads. */
  readonly scene: UnicornStudioScene | null;
  update(options: UnicornSceneOptions): void;
  destroy(): void;
}

/**
 * Renders a scene into `element` and keeps it in step with `options`. This is what every
 * framework component wraps, and it is a Svelte action as is: `use:mountScene={options}`.
 */
export function mountScene(element: HTMLElement, options: UnicornSceneOptions): UnicornSceneHandle {
  let scene: UnicornStudioScene | null = null;
  let unsubscribe: (() => void) | undefined;
  // What the live scene currently has, so sync() sends it only what changed.
  let applied: { paused: boolean; variant?: string; variables?: string };
  // Bumped by every create and teardown, so a create that finishes late knows it was superseded.
  let run = 0;

  // Without WebGL2 the SDK resolves a fallback scene that has no variable or variant methods,
  // which is why those calls are optional here and in create().
  const sync = () => {
    if (!scene) return;
    const paused = !!options.paused;
    if (paused !== applied.paused) scene.paused = paused;

    const variant = options.variant ?? options.preset;
    const variantChanged = !!variant && variant !== applied.variant;
    if (variantChanged) {
      if (scene.setVariant) scene.setVariant(variant);
      else scene.setPreset?.(variant);
    }

    // A variant resets the values it covers, so explicit variables go back on top of it.
    const variables = JSON.stringify(options.variables);
    if (options.variables && (variantChanged || variables !== applied.variables)) {
      scene.setVariables?.(options.variables);
    }
    applied = { paused, variant, variables };
  };

  const create = async () => {
    const current = ++run;
    const { projectId, jsonFilePath, sdkUrl, variables, variant, preset, lazyLoad = true, production = false } = options;
    const activeVariant = variant ?? preset;
    applied = { paused: false, variant: activeVariant, variables: JSON.stringify(variables) };
    try {
      if (!projectId && !jsonFilePath) throw new Error('UnicornScene needs a projectId or a jsonFilePath.');
      const sdk = await loadSdk(sdkUrl);
      if (current !== run) return;
      const created = await sdk.addScene({
        element,
        projectId,
        filePath: jsonFilePath,
        scale: options.scale,
        dpi: options.dpi,
        fps: options.fps,
        lazyLoad,
        production,
        fixed: options.fixed,
        altText: options.altText,
        ariaLabel: options.ariaLabel,
        initialVariables: variables,
        initialVariant: activeVariant,
        initialPreset: activeVariant,
        // The bundled SDK gets the bundled 3D model renderer, loaded only by scenes with a model.
        // An SDK from sdkUrl keeps fetching the renderer released with it.
        modelRenderer: sdkUrl ? undefined : () => import('../sdk/model-renderer.js'),
      });
      if (current !== run) return created.destroy();
      scene = created;
      unsubscribe = scene.onVariableChange?.((...change) => options.onVariableChange?.(...change));
      // Catches up on options that changed while the scene was loading.
      sync();
      options.onLoad?.(scene);
    } catch (error) {
      if (current === run) options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  };

  const teardown = () => {
    run++;
    unsubscribe?.();
    unsubscribe = undefined;
    scene?.destroy();
    scene = null;
  };

  create();

  return {
    get scene() {
      return scene;
    },
    update(next) {
      const previous = options;
      options = next;
      if (INIT_OPTIONS.some(key => previous[key] !== next[key])) {
        teardown();
        create();
      } else {
        sync();
      }
    },
    destroy: teardown,
  };
}
