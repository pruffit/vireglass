// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachForegroundControl, type ForegroundControl, type ForegroundMap } from '../dom/foreground';

const map: ForegroundMap = { href: 'data:image/png;base64,AA==', x: 0, y: 0, width: 24, height: 24, scale: 255 };
const makeSvg = (parent: Node = document.body) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  parent.appendChild(svg);
  return svg;
};
const attached = (svg: SVGSVGElement): ForegroundControl => {
  const control = attachForegroundControl(svg);
  if (control.status !== 'attached') throw new Error(control.reason);
  return control;
};

const controlledImages = () => {
  const requests: { image: HTMLImageElement; resolve(width?: number, height?: number): void; reject(error: Error): void }[] = [];
  vi.spyOn(window, 'Image').mockImplementation(function () {
    const image = document.createElement('img');
    let width = 0, height = 0;
    Object.defineProperty(image, 'naturalWidth', { get: () => width });
    Object.defineProperty(image, 'naturalHeight', { get: () => height });
    let resolve!: () => void, reject!: (error: Error) => void;
    const ready = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    image.decode = () => ready;
    requests.push({ image, resolve: (w = 24, h = 24) => { width = w; height = h; resolve(); }, reject });
    return image;
  } as unknown as typeof Image);
  return requests;
};

beforeEach(() => {
  // jsdom does not render SVG filters. This supplies its absent default `none`, while retaining
  // inline filter values for lifecycle/ownership checks; pixel behavior is a browser concern.
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => ({
    filter: (element as SVGSVGElement).style.filter || 'none',
  }) as CSSStyleDeclaration);
});

describe('prepared internal foreground maps', () => {
  it('keeps the old graph while pending and applies an immutable request snapshot', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const filter = document.querySelector('filter')!;
    const image = filter.querySelector('feImage')!;
    const inline = svg.getAttribute('style');
    const next = { ...map, href: 'data:image/png;base64,AQ==', width: 30, scale: 128 };
    const pending = control.setMapPrepared(next);
    next.href = 'mutated'; next.width = 0; next.scale = 1;
    expect(image.getAttribute('href')).toBe(map.href);
    expect(svg.getAttribute('style')).toBe(inline);
    requests[0].resolve();
    await expect(pending).resolves.toBe('applied');
    expect(document.querySelector('filter')).toBe(filter);
    expect(filter.querySelector('feImage')).toBe(image);
    expect(image.getAttribute('href')).toBe('data:image/png;base64,AQ==');
    expect(image.getAttribute('width')).toBe('30');
    expect(filter.querySelector('feDisplacementMap')!.getAttribute('scale')).toBe('128');
    control.destroy();
    expect(requests[0].image.hasAttribute('src')).toBe(false);
  });

  it('captures inherited structural map fields and reads each getter once', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    const reads: Record<string, number> = {};
    const inherited = Object.create(Object.fromEntries(Object.entries(map))) as ForegroundMap;
    for (const key of Object.keys(map) as (keyof ForegroundMap)[]) {
      Object.defineProperty(Object.getPrototypeOf(inherited), key, { get: () => { reads[key] = (reads[key] || 0) + 1; return map[key]; } });
    }
    const pending = control.setMapPrepared(inherited);
    expect(requests[0].image.getAttribute('src')).toBe(map.href);
    requests[0].resolve();
    await expect(pending).resolves.toBe('applied');
    expect(reads).toEqual({ scale: 1, href: 1, x: 1, y: 1, width: 1, height: 1 });
    expect(document.querySelector('feImage')!.getAttribute('href')).toBe(map.href);
    control.destroy();
  });

  it('does not supersede valid pending work when captured getter values become invalid', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const before = document.querySelector('filter')!.outerHTML;
    const valid = control.setMapPrepared({ ...map, href: 'valid.png' });
    const changing = { ...map, get href() { this.width = 0; return 'getter.png'; } };
    await expect(control.setMapPrepared(changing)).rejects.toThrow('invalid foreground map');
    expect(requests).toHaveLength(1);
    expect(requests[0].image.getAttribute('src')).toBe('valid.png');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    requests[0].resolve();
    await expect(valid).resolves.toBe('applied');
    control.destroy();
  });

  it('settles a superseded request promptly and ignores its late decode completion', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const first = control.setMapPrepared({ ...map, href: 'first.png' });
    const second = control.setMapPrepared({ ...map, href: 'second.png' });
    await expect(first).resolves.toBe('superseded'); // Its decoder has not settled.
    expect(requests[0].image.hasAttribute('src')).toBe(false);
    requests[1].resolve();
    await expect(second).resolves.toBe('applied');
    requests[0].resolve();
    await Promise.resolve();
    expect(document.querySelector('feImage')!.getAttribute('href')).toBe('second.png');
    control.destroy();
  });

  it.each(['off', 'zero', 'destroy', 'sync'])('cancels pending work on %s without resurrecting it', async (action) => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const pending = control.setMapPrepared({ ...map, href: 'late.png' });
    if (action === 'destroy') control.destroy();
    else control.setMap(action === 'off' ? null : action === 'zero' ? { ...map, scale: 0 } : { ...map, href: 'sync.png' });
    await expect(pending).resolves.toBe('superseded');
    requests[0].resolve();
    await Promise.resolve();
    expect(document.querySelectorAll('filter')).toHaveLength(action === 'sync' ? 1 : 0);
    if (action === 'sync') expect(document.querySelector('feImage')!.getAttribute('href')).toBe('sync.png');
    control.destroy();
    await expect(control.setMapPrepared(map)).rejects.toThrow('destroyed');
  });

  it('preserves an active map and pending valid request when a new request is invalid', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const before = document.querySelector('filter')!.outerHTML;
    const pending = control.setMapPrepared({ ...map, href: 'valid.png' });
    await expect(control.setMapPrepared({ ...map, width: 0 })).rejects.toThrow('invalid foreground map');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    expect(requests).toHaveLength(1);
    requests[0].resolve();
    await expect(pending).resolves.toBe('applied');
    control.destroy();
  });

  it('preserves the active graph on decode failure or empty decoded input', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const before = document.querySelector('filter')!.outerHTML;
    const failed = control.setMapPrepared({ ...map, href: 'broken.png' });
    requests[0].reject(new Error('decode failed'));
    await expect(failed).rejects.toThrow('decode failed');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    expect(requests[0].image.hasAttribute('src')).toBe(false);
    const empty = control.setMapPrepared({ ...map, href: 'empty.png' });
    requests[1].resolve(0, 0);
    await expect(empty).rejects.toThrow('image is empty');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    control.destroy();
  });

  it('cancels after a tree move even when its decoder never resolves', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const pending = control.setMapPrepared({ ...map, href: 'moved.png' });
    const parent = document.createElement('div'); document.body.appendChild(parent);
    parent.attachShadow({ mode: 'open' }).appendChild(svg);
    await expect(pending).rejects.toThrow('moved or detached');
    expect(requests[0].image.hasAttribute('src')).toBe(false);
    control.destroy();
    expect(document.querySelectorAll('filter')).toHaveLength(0);
  });

  it('cancels same-root reparenting and preserves an external filter owner', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const moved = control.setMapPrepared({ ...map, href: 'reparent.png' });
    const parent = document.createElement('div'); document.body.appendChild(parent); parent.appendChild(svg);
    await expect(moved).rejects.toThrow('moved or detached');
    const before = document.querySelector('filter')!.outerHTML;
    const replaced = control.setMapPrepared({ ...map, href: 'owner.png' });
    svg.style.filter = 'contrast(2)';
    await expect(replaced).rejects.toThrow('ownership changed');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    expect(requests.every(({ image }) => !image.hasAttribute('src'))).toBe(true);
    control.destroy();
    expect(svg.style.filter).toBe('contrast(2)');
  });

  it('rechecks computed ownership at commit even without a mutation notification', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    control.setMap(map);
    const before = document.querySelector('filter')!.outerHTML;
    const pending = control.setMapPrepared({ ...map, href: 'cssom.png' });
    vi.mocked(window.getComputedStyle).mockReturnValue({ filter: 'blur(2px)' } as CSSStyleDeclaration);
    requests[0].resolve();
    await expect(pending).rejects.toThrow('overridden');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    control.destroy();
  });

  it.each(['ancestor', 'shadow-host'])('cancels an %s attribute override while decode remains pending', async (kind) => {
    const requests = controlledImages();
    const parent = document.createElement('div'); document.body.appendChild(parent);
    const tree = kind === 'shadow-host' ? parent.attachShadow({ mode: 'open' }) : parent;
    const svg = makeSvg(tree), control = attached(svg);
    control.setMap(map);
    const filter = tree.querySelector('filter') ?? document.querySelector('filter')!;
    const before = filter.outerHTML;
    vi.mocked(window.getComputedStyle).mockImplementation((element) => ({
      filter: parent.classList.contains('author') ? 'blur(2px)' : (element as SVGSVGElement).style.filter || 'none',
    }) as CSSStyleDeclaration);
    const pending = control.setMapPrepared({ ...map, href: 'ancestor.png' });
    parent.className = 'author';
    await expect(pending).rejects.toThrow('overridden');
    expect(filter.outerHTML).toBe(before);
    expect(requests[0].image.hasAttribute('src')).toBe(false);
    control.destroy();
    expect(window.getComputedStyle(svg).filter).toBe('blur(2px)');
  });

  it('cancels pending coordinates when a shadow host moves within the same document', async () => {
    const requests = controlledImages();
    const host = document.createElement('div'); document.body.appendChild(host);
    const tree = host.attachShadow({ mode: 'open' });
    const svg = makeSvg(tree), control = attached(svg);
    control.setMap(map);
    const filter = tree.querySelector('filter')!;
    const before = filter.outerHTML;
    const pending = control.setMapPrepared({ ...map, href: 'host-move.png' });
    const parent = document.createElement('div'); document.body.appendChild(parent); parent.appendChild(host);
    await expect(pending).rejects.toThrow('moved or detached');
    expect(svg.getRootNode()).toBe(tree);
    expect(filter.outerHTML).toBe(before);
    expect(requests[0].image.hasAttribute('src')).toBe(false);
    control.destroy();
  });

  it('does not cancel its own initial commit and disconnects pending observers afterwards', async () => {
    const requests = controlledImages();
    const svg = makeSvg(), control = attached(svg);
    const pending = control.setMapPrepared(map);
    requests[0].resolve();
    await expect(pending).resolves.toBe('applied');
    svg.style.color = 'blue';
    await Promise.resolve();
    expect(document.querySelectorAll('filter')).toHaveLength(1);
    await expect(control.setMapPrepared(null)).resolves.toBe('disabled');
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    expect(svg.style.color).toBe('blue');
    expect(requests[0].image.hasAttribute('src')).toBe(false);
    control.destroy();
  });
});
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

describe('internal foreground control', () => {
  it('supports an HTML paint root without replacing its children and restores its style', () => {
    const anchor = document.createElement('a');
    anchor.setAttribute('style', 'color: red ; --kept : 4');
    anchor.innerHTML = '<svg></svg><span>label</span><span>badge</span>';
    document.body.appendChild(anchor);
    const children = Array.from(anchor.childNodes);
    const original = anchor.outerHTML;
    const control = attachForegroundControl(anchor);
    if (control.status !== 'attached') throw new Error(control.reason);
    control.setMap(map);
    expect(Array.from(anchor.childNodes)).toEqual(children);
    control.destroy();
    expect(anchor.outerHTML).toBe(original);
    expect(document.querySelectorAll('filter')).toHaveLength(0);
  });

  it('does not replace an HTML author filter or an external filter owner', () => {
    const anchor = document.createElement('a');
    anchor.style.filter = 'blur(1px)';
    document.body.appendChild(anchor);
    expect(attachForegroundControl(anchor).status).toBe('unsupported');
    anchor.style.removeProperty('filter');
    const control = attachForegroundControl(anchor);
    if (control.status !== 'attached') throw new Error(control.reason);
    control.setMap(map);
    anchor.style.filter = 'contrast(2)';
    expect(() => control.setMap(map)).toThrow('ownership');
    control.destroy();
    expect(anchor.style.filter).toBe('contrast(2)');
  });
  it('rejects an existing author filter without changing the element', () => {
    const svg = makeSvg();
    svg.setAttribute('style', 'fill: red; filter: blur(1px) !important');
    const before = svg.outerHTML;
    expect(attachForegroundControl(svg)).toMatchObject({ status: 'unsupported', reason: 'author filter is present' });
    expect(svg.outerHTML).toBe(before);
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    const withAttribute = makeSvg();
    withAttribute.setAttribute('filter', 'url(#author)');
    const original = withAttribute.outerHTML;
    expect(attachForegroundControl(withAttribute).status).toBe('unsupported');
    expect(withAttribute.outerHTML).toBe(original);
  });

  it('restores an explicit inline none with its original priority and formatting', () => {
    const svg = makeSvg();
    svg.setAttribute('style', 'fill: red ; filter : none !important');
    const before = svg.getAttribute('style');
    const control = attached(svg);
    control.setMap(map);
    control.destroy();
    expect(svg.getAttribute('style')).toBe(before);
    expect(svg.style.getPropertyPriority('filter')).toBe('important');
  });

  it('owns one filter graph and restores exact original markup on zero, off and destroy', () => {
    const svg = makeSvg();
    svg.setAttribute('style', 'fill: red ; --sample : 4');
    const before = svg.outerHTML;
    const control = attached(svg);
    control.setMap({ ...map, scale: 0 });
    expect(svg.outerHTML).toBe(before);
    control.setMap(map);
    expect(document.querySelectorAll('filter')).toHaveLength(1);
    expect(svg.style.filter).toContain('vireglass-foreground-control-');
    control.setMap({ ...map, scale: 128 });
    expect(document.querySelectorAll('filter')).toHaveLength(1);
    control.setMap(null);
    expect(svg.outerHTML).toBe(before);
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    control.destroy(); control.destroy();
    expect(svg.outerHTML).toBe(before);
    expect(() => control.setMap(map)).toThrow('destroyed');
  });

  it('preserves other owners changes and refuses to overwrite a new filter', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    svg.style.color = 'blue';
    control.setMap(null);
    expect(svg.style.color).toBe('blue');
    expect(svg.style.filter).toBe('');
    control.setMap(map);
    svg.style.filter = 'blur(2px)';
    expect(() => control.setMap(map)).toThrow('ownership changed');
    control.destroy();
    expect(svg.style.filter).toBe('blur(2px)');
    expect(svg.style.color).toBe('blue');
    expect(document.querySelectorAll('filter')).toHaveLength(0);
  });

  it('does not disturb an active graph when a replacement map is invalid', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const before = svg.style.filter;
    const filter = document.querySelector('filter')!;
    const graphBefore = filter.outerHTML;
    for (const invalid of [{ ...map, width: 0 }, { ...map, x: NaN }, { ...map, href: ' ' }, { ...map, href: 1 }]) {
      expect(() => control.setMap(invalid as ForegroundMap)).toThrow('invalid foreground map');
      expect(document.querySelector('filter')).toBe(filter);
      expect(filter.outerHTML).toBe(graphBefore);
    }
    expect(svg.style.filter).toBe(before);
    expect(document.querySelectorAll('filter')).toHaveLength(1);
    control.destroy();
  });

  it('retains the active graph and changes only dirty map attributes', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const filter = document.querySelector('filter')!;
    const image = filter.querySelector('feImage')!;
    const transfer = filter.querySelector('feComponentTransfer')!;
    const displacement = filter.querySelector('feDisplacementMap')!;
    const host = filter.closest('svg');
    const id = filter.id;
    const inline = svg.getAttribute('style');
    const observer = new MutationObserver(() => {});
    observer.observe(filter, { subtree: true, attributes: true, childList: true });
    observer.observe(svg, { attributes: true });
    control.setMap({ ...map });
    expect(observer.takeRecords()).toHaveLength(0);
    const replacement = { ...map, href: 'data:image/png;base64,AQ==', x: -2, y: -3, width: 28, height: 30, scale: 128 };
    control.setMap(replacement);
    expect(document.querySelector('filter')).toBe(filter);
    expect(filter.closest('svg')).toBe(host);
    expect(filter.id).toBe(id);
    expect(filter.querySelector('feImage')).toBe(image);
    expect(filter.querySelector('feComponentTransfer')).toBe(transfer);
    expect(filter.querySelector('feDisplacementMap')).toBe(displacement);
    expect(svg.getAttribute('style')).toBe(inline);
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      expect(filter.getAttribute(key)).toBe(String(replacement[key]));
      expect(image.getAttribute(key)).toBe(String(replacement[key]));
    }
    expect(image.getAttribute('href')).toBe(replacement.href);
    expect(displacement.getAttribute('scale')).toBe('128');
    expect(observer.takeRecords().every((record) => record.type === 'attributes' && record.target !== svg)).toBe(true);
    observer.disconnect();
    control.setMap(null);
    expect(host!.isConnected).toBe(false);
    control.setMap(map);
    expect(document.querySelector('filter')).not.toBe(filter);
    control.destroy();
    expect(svg.hasAttribute('style')).toBe(false);
  });

  it('does not replace a graph removed by another owner', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const host = document.querySelector('filter')!.closest('svg')!;
    host.remove();
    expect(() => control.setMap({ ...map, scale: 128 })).toThrow('host ownership changed');
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    control.destroy();
    expect(svg.hasAttribute('style')).toBe(false);
  });

  it('leaves an active map unchanged when author CSS overrides its filter', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const before = document.querySelector('filter')!.outerHTML;
    vi.mocked(window.getComputedStyle).mockReturnValue({ filter: 'blur(2px)' } as CSSStyleDeclaration);
    expect(() => control.setMap({ ...map, scale: 128 })).toThrow('overridden');
    expect(document.querySelector('filter')!.outerHTML).toBe(before);
    control.destroy();
    expect(window.getComputedStyle(svg).filter).toBe('blur(2px)');
  });

  it.each(['suffix', 'chain', 'other-document'])('rejects a computed %s reference without changing the active map', (kind) => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const filter = document.querySelector('filter')!;
    const before = filter.outerHTML;
    const owned = `url("#${filter.id}")`;
    const value = kind === 'suffix' ? `url("#${filter.id}0")` :
      kind === 'chain' ? `${owned} blur(2px)` : `url("https://other.invalid/#${filter.id}")`;
    vi.mocked(window.getComputedStyle).mockReturnValue({ filter: value } as CSSStyleDeclaration);
    expect(() => control.setMap({ ...map, scale: 128 })).toThrow('overridden');
    expect(document.querySelector('filter')).toBe(filter);
    expect(filter.outerHTML).toBe(before);
    control.destroy();
    expect(window.getComputedStyle(svg).filter).toBe(value);
  });

  it.each(['double-quoted', 'single-quoted', 'unquoted', 'absolute', 'encoded-fragment'])('accepts an exact %s computed reference', (kind) => {
    const svg = makeSvg();
    const control = attached(svg);
    vi.mocked(window.getComputedStyle).mockImplementation((element) => {
      const inline = (element as SVGSVGElement).style.filter;
      if (!inline) return { filter: 'none' } as CSSStyleDeclaration;
      const id = /#([^"')]+)/.exec(inline)![1];
      const value = kind === 'absolute' ? `url("${new URL(`#${id}`, document.URL).href}")` :
        kind === 'single-quoted' ? `url('#${id}')` : kind === 'unquoted' ? `url(#${id})` :
          kind === 'encoded-fragment' ? `url("#${id.replace('-', '%2D')}")` : `url("#${id}")`;
      return { filter: value } as CSSStyleDeclaration;
    });
    control.setMap(map);
    const filter = document.querySelector('filter')!;
    control.setMap({ ...map, scale: 128 });
    expect(document.querySelector('filter')).toBe(filter);
    expect(filter.querySelector('feDisplacementMap')!.getAttribute('scale')).toBe('128');
    control.destroy();
  });

  it('cleans an initial graph if the computed reference points to a different ID', () => {
    const svg = makeSvg();
    const control = attached(svg);
    vi.mocked(window.getComputedStyle).mockImplementation((element) => {
      const inline = (element as SVGSVGElement).style.filter;
      const id = inline ? /#([^"')]+)/.exec(inline)![1] : '';
      return { filter: inline ? `url("#${id}0")` : 'none' } as CSSStyleDeclaration;
    });
    expect(() => control.setMap(map)).toThrow('was not applied');
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    expect(svg.hasAttribute('style')).toBe(false);
    control.destroy();
  });

  it('rejects updates after a target moves into another tree, then cleans its old host', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const host = document.createElement('div'); document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' }); root.appendChild(svg);
    expect(() => control.setMap(map)).toThrow('moved or detached');
    control.destroy();
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    expect(svg.style.filter).toBe('');
  });

  it('uses SourceGraphic and a half-byte correction for neutral and the known one-unit vector', () => {
    const svg = makeSvg();
    const control = attached(svg);
    control.setMap(map);
    const filter = document.querySelector('filter')!;
    const transfer = filter.querySelector('feFuncR')!;
    const intercept = Number(transfer.getAttribute('intercept'));
    const displacement = filter.querySelector('feDisplacementMap')!;
    expect(displacement.getAttribute('in')).toBe('SourceGraphic');
    expect(displacement.getAttribute('in2')).toBe('field');
    expect(displacement.getAttribute('scale')).toBe('255');
    expect(255 * (128 / 255 + intercept - 0.5)).toBeCloseTo(0, 10);
    expect(255 * (129 / 255 + intercept - 0.5)).toBeCloseTo(1, 10);
    control.destroy();
  });

  it('places its own definitions in the same shadow root and removes them', () => {
    const parent = document.createElement('div'); document.body.appendChild(parent);
    const root = parent.attachShadow({ mode: 'open' });
    const svg = makeSvg(root);
    const control = attached(svg);
    control.setMap(map);
    expect(root.querySelectorAll('filter')).toHaveLength(1);
    expect(document.querySelectorAll('filter')).toHaveLength(0);
    control.destroy();
    expect(root.querySelectorAll('filter')).toHaveLength(0);
  });
});
