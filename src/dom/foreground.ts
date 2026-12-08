/** Internal control adapter for testing a caller-supplied displacement map.
 * HTML roots include their entire painted subtree, including backgrounds and shadows; this does
 * not define an optical field. The caller must validate bounds, transforms and paint ownership. */
const SVG_NS = 'http://www.w3.org/2000/svg';
let nextId = 0;

export type ForegroundMap = {
  /** Caller-owned image URL: RG channels encode displacement about 128, alpha must be opaque. */
  href: string;
  /** Map and filter region in SVG user space or the HTML root's local CSS pixel space. The caller must cover the entire
   * desired output, including displaced strokes: pixels outside this region can be clipped.
   * Use neutral map values outside the displacement zone; the region itself is not that zone. */
  x: number; y: number; width: number; height: number;
  /** SVG feDisplacementMap scale in the same user space. */
  scale: number;
};

export type ForegroundControl = {
  status: 'attached';
  /** null disables the effect. A scale of zero is also an exact bypass. */
  setMap(map: ForegroundMap | null): void;
  /** Decode an immutable request before changing the active graph. New valid requests or sync
   * updates supersede pending work. Null/zero disables immediately. Decode/context errors reject
   * without replacing the active map. Image.decode readiness is not a general SVG paint guarantee. */
  setMapPrepared(map: ForegroundMap | null): Promise<'applied' | 'superseded' | 'disabled'>;
  destroy(): void;
};

export type ForegroundResult = ForegroundControl | { status: 'unsupported'; reason: string };

/**
 * Owns only the target's inline filter property and a private filter host. An existing author
 * filter is not composed or overwritten. The caller must keep the target in its original tree and
 * must stop using this control if author CSS begins to own its filter while it is attached.
 */
export function attachForegroundControl(target: SVGSVGElement | HTMLElement): ForegroundResult {
  if (!target.isConnected) return { status: 'unsupported', reason: 'target is detached' };
  const root = target.getRootNode();
  if (!(root instanceof Document) && !(root instanceof ShadowRoot)) {
    return { status: 'unsupported', reason: 'unsupported tree root' };
  }
  const doc = target.ownerDocument;
  const parent = root instanceof Document ? root.body : root;
  if (!parent || !doc.defaultView) return { status: 'unsupported', reason: 'no rendering document' };
  if (target.hasAttribute('filter') || doc.defaultView.getComputedStyle(target).filter !== 'none') {
    return { status: 'unsupported', reason: 'author filter is present' };
  }
  const originalStyle = target.getAttribute('style');
  const prior = target.style.getPropertyValue('filter');
  const priority = target.style.getPropertyPriority('filter');
  const originalCss = target.style.cssText;
  let host: SVGSVGElement | null = null;
  let graph: {
    filter: SVGFilterElement;
    image: SVGFEImageElement;
    transfer: SVGFEComponentTransferElement;
    displacement: SVGFEDisplacementMapElement;
  } | null = null;
  let applied = '';
  let destroyed = false;
  let preparation = 0;
  let pending: { cancel(): void } | null = null;
  let decodedImage: HTMLImageElement | null = null;
  const ownsComputedFilter = (id: string) => {
    const value = doc.defaultView!.getComputedStyle(target).filter.trim();
    const singleUrl = /^url\((?:"([^"]*)"|'([^']*)'|([^\s"'()]+))\)$/i.exec(value);
    if (!singleUrl) return false;
    try {
      const reference = new URL(singleUrl[1] ?? singleUrl[2] ?? singleUrl[3]!, doc.baseURI);
      const current = new URL(doc.URL);
      if (decodeURIComponent(reference.hash.slice(1)) !== id) return false;
      reference.hash = ''; current.hash = '';
      return reference.href === current.href;
    } catch {
      return false;
    }
  };

  const clear = () => {
    // Do not erase a filter that another owner installed after us.
    if (applied && target.style.getPropertyValue('filter') === applied && !target.style.getPropertyPriority('filter')) {
      if (prior) target.style.setProperty('filter', prior, priority);
      else target.style.removeProperty('filter');
      if (originalStyle === null && target.style.length === 0) target.removeAttribute('style');
      else if (originalStyle !== null && target.style.cssText === originalCss) target.setAttribute('style', originalStyle);
    }
    host?.remove();
    host = null;
    graph = null;
    decodedImage?.removeAttribute('src');
    decodedImage = null;
    applied = '';
    if (originalStyle === null && target.style.length === 0) target.removeAttribute('style');
  };

  const disabled = (map: ForegroundMap | null) => map === null || (typeof map === 'object' && map.scale === 0);
  function validateMap(map: ForegroundMap | null): asserts map is ForegroundMap {
    if (!map || typeof map !== 'object' || ![map.x, map.y, map.width, map.height, map.scale].every(Number.isFinite) || map.width <= 0 || map.height <= 0 || typeof map.href !== 'string' || !map.href.trim()) {
      throw new Error('invalid foreground map');
    }
  }
  const assertContext = () => {
    if (target.ownerDocument !== doc || target.getRootNode() !== root || !target.isConnected) throw new Error('foreground target moved or detached');
    if (applied && (target.style.getPropertyValue('filter') !== applied || target.style.getPropertyPriority('filter'))) throw new Error('foreground filter ownership changed');
    if (!applied && (target.hasAttribute('filter') || doc.defaultView!.getComputedStyle(target).filter !== 'none')) throw new Error('author filter is present');
    if (graph) {
      if (!host?.isConnected || host.getRootNode() !== root || (root.getElementById(graph.filter.id) as Element | null) !== graph.filter ||
        graph.image.parentNode !== graph.filter || graph.transfer.parentNode !== graph.filter || graph.displacement.parentNode !== graph.filter) {
        throw new Error('foreground filter host ownership changed');
      }
      if (!ownsComputedFilter(graph.filter.id)) throw new Error('foreground filter was overridden');
    }
  };
  const cancelPreparation = () => {
    preparation++;
    pending?.cancel();
    pending = null;
  };
  const commitMap = (map: ForegroundMap | null) => {
      if (destroyed) throw new Error('foreground control is destroyed');
      if (disabled(map)) {
        clear();
        // Accessing an SVG's CSSStyleDeclaration can lazily materialize an empty style attribute.
        // Flush it before returning so the disabled control restores an originally absent style.
        if (originalStyle === null && target.getAttribute('style') === '' && target.style.length === 0) target.removeAttribute('style');
        return;
      }
      validateMap(map);
      assertContext();
      if (graph) {
        // Keep the active graph and inline filter intact. Image readiness is still asynchronous;
        // in-place href updates do not promise atomic pixels or freedom from transient frames.
        const update = (element: Element, name: string, value: string) => {
          if (element.getAttribute(name) !== value) element.setAttribute(name, value);
        };
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          update(graph.filter, key, String(map[key]));
          update(graph.image, key, String(map[key]));
        }
        update(graph.image, 'href', map.href);
        update(graph.displacement, 'scale', String(map.scale));
        return;
      }
      let id: string;
      do { id = `vireglass-foreground-control-${++nextId}`; } while (root.getElementById(id));
      const svg = doc.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.position = 'absolute'; svg.style.pointerEvents = 'none';
      const defs = doc.createElementNS(SVG_NS, 'defs');
      const filter = doc.createElementNS(SVG_NS, 'filter');
      filter.id = id;
      filter.setAttribute('filterUnits', 'userSpaceOnUse');
      filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      for (const key of ['x', 'y', 'width', 'height'] as const) filter.setAttribute(key, String(map[key]));
      const image = doc.createElementNS(SVG_NS, 'feImage');
      for (const key of ['x', 'y', 'width', 'height'] as const) image.setAttribute(key, String(map[key]));
      image.setAttribute('href', map.href); image.setAttribute('preserveAspectRatio', 'none'); image.setAttribute('result', 'map');
      // 128/255 -> 0.5 exactly; 128 is the caller's encoded neutral byte.
      const transfer = doc.createElementNS(SVG_NS, 'feComponentTransfer');
      transfer.setAttribute('in', 'map'); transfer.setAttribute('result', 'field');
      for (const channel of ['R', 'G']) {
        const fn = doc.createElementNS(SVG_NS, `feFunc${channel}`);
        fn.setAttribute('type', 'linear'); fn.setAttribute('slope', '1');
        fn.setAttribute('intercept', String(-0.5 / 255)); transfer.appendChild(fn);
      }
      const displacement = doc.createElementNS(SVG_NS, 'feDisplacementMap');
      displacement.setAttribute('in', 'SourceGraphic'); displacement.setAttribute('in2', 'field');
      displacement.setAttribute('scale', String(map.scale));
      displacement.setAttribute('xChannelSelector', 'R'); displacement.setAttribute('yChannelSelector', 'G');
      filter.append(image, transfer, displacement); defs.appendChild(filter); svg.appendChild(defs);
      parent.appendChild(svg); host = svg;
      graph = { filter, image, transfer, displacement };
      applied = `url(#${id})`;
      target.style.setProperty('filter', applied);
      applied = target.style.getPropertyValue('filter');
      if (!ownsComputedFilter(id)) {
        clear();
        throw new Error('foreground filter was not applied');
      }
  };

  return {
    status: 'attached',
    setMap(map) {
      if (destroyed) throw new Error('foreground control is destroyed');
      if (!disabled(map)) { validateMap(map); assertContext(); }
      cancelPreparation();
      commitMap(map);
      decodedImage?.removeAttribute('src');
      decodedImage = null;
    },
    async setMapPrepared(map) {
      if (destroyed) throw new Error('foreground control is destroyed');
      if (map !== null && typeof map !== 'object') throw new Error('invalid foreground map');
      const scale = map === null ? 0 : map.scale;
      if (map === null || scale === 0) {
        cancelPreparation();
        commitMap(null);
        return 'disabled';
      }
      // Read required structural fields once, including inherited/getter properties, and validate
      // that captured request before superseding valid work or starting an image request.
      const snapshot = { href: map.href, x: map.x, y: map.y, width: map.width, height: map.height, scale };
      validateMap(snapshot);
      assertContext();
      const image = new doc.defaultView!.Image();
      if (typeof image.decode !== 'function') throw new Error('foreground image decoding is unavailable');
      cancelPreparation();
      const version = preparation;
      const cancellation: { reason: Error | 'superseded' | null } = { reason: null };
      let observer: MutationObserver | null = null;
      let release!: (value: 'superseded') => void;
      const stopped = new Promise<'superseded'>((resolve) => { release = resolve; });
      const stop = (why: Error | 'superseded') => {
        if (cancellation.reason) return;
        cancellation.reason = why;
        observer?.disconnect();
        release('superseded');
        image.removeAttribute('src');
      };
      const request = { cancel: () => stop('superseded') };
      pending = request;
      try {
        // Observe only while pending. Capture the ancestor chain, including shadow hosts, rather
        // than every attribute in the document. Other CSS dependencies are rechecked at commit.
        const ancestors: Element[] = [];
        const trees = new Set<Node>();
        for (let ancestor: Element | null = target; ancestor;) {
          ancestors.push(ancestor);
          const tree = ancestor.getRootNode();
          trees.add(tree);
          ancestor = ancestor.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null);
        }
        observer = new doc.defaultView!.MutationObserver((records) => {
          if (pending !== request) return;
          try {
            if (records.some((record) => [...record.removedNodes].some((node) => ancestors.some((ancestor) => node === ancestor || node.contains(ancestor))))) {
              throw new Error('foreground target moved or detached');
            }
            assertContext();
          } catch (error) {
            stop(error instanceof Error ? error : new Error(String(error)));
          }
        });
        for (const ancestor of ancestors) observer.observe(ancestor, { attributes: true });
        for (const tree of trees) observer.observe(tree, { childList: true, subtree: true });
        image.src = snapshot.href;
        const outcome = await Promise.race([image.decode().then(() => 'decoded' as const), stopped]);
        if (cancellation.reason instanceof Error) throw cancellation.reason;
        if (outcome === 'superseded' || version !== preparation || destroyed) return 'superseded';
        if (!image.naturalWidth || !image.naturalHeight) throw new Error('foreground map image is empty');
        assertContext();
        commitMap(snapshot);
        decodedImage?.removeAttribute('src');
        decodedImage = image;
        return 'applied';
      } catch (error) {
        if (cancellation.reason instanceof Error) throw cancellation.reason;
        if (cancellation.reason === 'superseded' || version !== preparation || destroyed) return 'superseded';
        throw error;
      } finally {
        observer?.disconnect();
        if (pending === request) pending = null;
        if (decodedImage !== image) image.removeAttribute('src');
      }
    },
    destroy() {
      if (!destroyed) {
        cancelPreparation();
        clear();
        if (originalStyle === null && target.getAttribute('style') === '' && target.style.length === 0) target.removeAttribute('style');
        destroyed = true;
      }
    },
  };
}
