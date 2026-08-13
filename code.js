// code.js - Figma plugin main thread
// Reads the current selection and serialises every layer into the
// Transfer Layer Exchange format (.tlx = JSON) consumed by the AE script.

figma.showUI(__html__, { width: 420, height: 96 });

const SCHEMA_VERSION = '1.0.0';

function rgba(color, opacity) {
  return {
    r: Math.round(color.r * 255),
    g: Math.round(color.g * 255),
    b: Math.round(color.b * 255),
    a: typeof opacity === 'number' ? opacity : 1
  };
}

function readCorners(node) {
  if ('topLeftRadius' in node) {
    return {
      topLeft: node.topLeftRadius,
      topRight: node.topRightRadius,
      bottomRight: node.bottomRightRadius,
      bottomLeft: node.bottomLeftRadius
    };
  }
  const r = 'cornerRadius' in node && typeof node.cornerRadius === 'number' ? node.cornerRadius : 0;
  return { topLeft: r, topRight: r, bottomRight: r, bottomLeft: r };
}

function readEffects(node) {
  if (!('effects' in node)) return [];
  return node.effects.filter(function (e) { return e.visible !== false; }).map(function (e) {
    if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
      return {
        type: e.type,
        color: rgba(e.color, e.color.a),
        offset: { x: e.offset.x, y: e.offset.y },
        radius: e.radius,
        spread: e.spread || 0,
        blendMode: e.blendMode
      };
    }
    return { type: e.type, radius: e.radius };
  });
}

function readFills(node) {
  if (!('fills' in node) || node.fills === figma.mixed) return [];
  return node.fills.filter(function (f) { return f.visible !== false; }).map(function (f) {
    if (f.type === 'SOLID') {
      return { type: 'SOLID', color: rgba(f.color, f.opacity), opacity: f.opacity == null ? 1 : f.opacity };
    }
    return {
      type: f.type,
      stops: (f.gradientStops || []).map(function (s) {
        return { position: s.position, color: rgba(s.color, s.color.a) };
      })
    };
  });
}

function readStrokes(node) {
  if (!('strokes' in node) || !node.strokes.length) return null;
  const s = node.strokes[0];
  return {
    weight: typeof node.strokeWeight === 'number' ? node.strokeWeight : 1,
    align: node.strokeAlign,
    color: s.type === 'SOLID' ? rgba(s.color, s.opacity) : null
  };
}

function parseSvgPathToSubpaths(d) {
  // Converts an SVG path "d" string (Figma's vectorPaths format) into
  // subpaths of {x, y, inX, inY, outX, outY} vertices, where in/out are
  // RELATIVE offsets from the vertex (matching After Effects' Shape object
  // tangent model). Returns null if the path uses a command we don't
  // support (e.g. arcs), so the caller can safely fall back to rasterizing
  // just that one shape instead of failing the whole transfer.
  var tokens = d.match(/[A-Za-z]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) || [];
  var i = 0;
  function nextNum() { return parseFloat(tokens[i++]); }
  function moreNums() { return i < tokens.length && /^-?\d/.test(tokens[i]); }

  var subpaths = [];
  var verts = [];
  var curX = 0, curY = 0, startX = 0, startY = 0;

  function startSubpath(x, y) {
    if (verts.length) subpaths.push({ points: verts, closed: false });
    verts = [{ x: x, y: y, inX: null, inY: null, outX: null, outY: null }];
    startX = x; startY = y; curX = x; curY = y;
  }
  function lineTo(x, y) {
    if (!verts.length) { startSubpath(x, y); return; }
    verts.push({ x: x, y: y, inX: null, inY: null, outX: null, outY: null });
    curX = x; curY = y;
  }
  function curveTo(x1, y1, x2, y2, x, y) {
    if (!verts.length) startSubpath(curX, curY);
    var prev = verts[verts.length - 1];
    prev.outX = x1; prev.outY = y1;
    verts.push({ x: x, y: y, inX: x2, inY: y2, outX: null, outY: null });
    curX = x; curY = y;
  }
  function quadTo(x1, y1, x, y) {
    var sx = curX, sy = curY;
    var c1x = sx + (2 / 3) * (x1 - sx), c1y = sy + (2 / 3) * (y1 - sy);
    var c2x = x + (2 / 3) * (x1 - x), c2y = y + (2 / 3) * (y1 - y);
    curveTo(c1x, c1y, c2x, c2y, x, y);
  }
  function closeSubpath() {
    if (verts.length) { subpaths.push({ points: verts, closed: true }); verts = []; }
    curX = startX; curY = startY;
  }

  while (i < tokens.length) {
    var t = tokens[i++];
    if (t === 'M') { startSubpath(nextNum(), nextNum()); while (moreNums()) lineTo(nextNum(), nextNum()); }
    else if (t === 'm') { startSubpath(curX + nextNum(), curY + nextNum()); while (moreNums()) lineTo(curX + nextNum(), curY + nextNum()); }
    else if (t === 'L') { while (moreNums()) lineTo(nextNum(), nextNum()); }
    else if (t === 'l') { while (moreNums()) lineTo(curX + nextNum(), curY + nextNum()); }
    else if (t === 'C') { while (moreNums()) curveTo(nextNum(), nextNum(), nextNum(), nextNum(), nextNum(), nextNum()); }
    else if (t === 'c') {
      while (moreNums()) {
        var x1 = curX + nextNum(), y1 = curY + nextNum();
        var x2 = curX + nextNum(), y2 = curY + nextNum();
        var x = curX + nextNum(), y = curY + nextNum();
        curveTo(x1, y1, x2, y2, x, y);
      }
    }
    else if (t === 'Q') { while (moreNums()) quadTo(nextNum(), nextNum(), nextNum(), nextNum()); }
    else if (t === 'q') {
      while (moreNums()) {
        var qx1 = curX + nextNum(), qy1 = curY + nextNum();
        var qx = curX + nextNum(), qy = curY + nextNum();
        quadTo(qx1, qy1, qx, qy);
      }
    }
    else if (t === 'Z' || t === 'z') { closeSubpath(); }
    else { return null; } // unsupported command (arcs, smooth-curve shorthand) - bail out safely
  }
  if (verts.length) subpaths.push({ points: verts, closed: false });
  if (!subpaths.length) return null;

  return subpaths.map(function (sp) {
    return {
      closed: sp.closed,
      points: sp.points.map(function (v) {
        return {
          x: v.x,
          y: v.y,
          inX: v.inX == null ? 0 : (v.inX - v.x),
          inY: v.inY == null ? 0 : (v.inY - v.y),
          outX: v.outX == null ? 0 : (v.outX - v.x),
          outY: v.outY == null ? 0 : (v.outY - v.y)
        };
      })
    };
  });
}

async function serialise(node, origin, rasterize) {
  const box = node.absoluteBoundingBox || { x: 0, y: 0, width: 0, height: 0 };
  const layer = {
    id: node.id,
    name: node.name,
    type: node.type,
    visible: node.visible !== false,
    locked: !!node.locked,
    transform: {
      x: box.x - origin.x,
      y: box.y - origin.y,
      width: box.width,
      height: box.height,
      rotation: 'rotation' in node ? node.rotation : 0
    },
    opacity: 'opacity' in node ? node.opacity : 1,
    blendMode: 'blendMode' in node ? node.blendMode : 'NORMAL',
    corners: readCorners(node),
    fills: readFills(node),
    strokes: readStrokes(node),
    effects: readEffects(node),
    text: null,
    image: null,
    children: []
  };

  if (node.type === 'TEXT') {
    layer.text = {
      characters: node.characters,
      fontSize: node.fontSize === figma.mixed ? 16 : node.fontSize,
      fontName: node.fontName === figma.mixed ? { family: 'Arial', style: 'Regular' } : node.fontName,
      letterSpacing: node.letterSpacing,
      lineHeight: node.lineHeight,
      textAlignHorizontal: node.textAlignHorizontal
    };
  }

  const isVector = node.type === 'VECTOR' || node.type === 'BOOLEAN_OPERATION' || node.type === 'STAR' || node.type === 'POLYGON' || node.type === 'LINE';

  let vectorSubpaths = null;
  if (!rasterize && isVector && 'vectorPaths' in node && node.vectorPaths && node.vectorPaths.length) {
    try {
      const flat = [];
      for (const vp of node.vectorPaths) {
        const parsed = parseSvgPathToSubpaths(vp.data);
        if (parsed) flat.push(...parsed);
      }
      // Shift from Figma's top-left-origin path coordinates to the centered-at-local-origin
      // convention this tool's rect/ellipse shapes already use (see buildShapeLayer in Transfer.jsx).
      if (flat.length) {
        vectorSubpaths = flat.map(sp => ({
          closed: sp.closed,
          points: sp.points.map(p => ({
            x: p.x - box.width / 2,
            y: p.y - box.height / 2,
            inX: p.inX, inY: p.inY, outX: p.outX, outY: p.outY
          }))
        }));
      }
    } catch (err) {
      vectorSubpaths = null; // falls through to the safe raster fallback below
    }
  }

  if (rasterize || (isVector && !vectorSubpaths)) {
    const bytes = await node.exportAsync({ constraint: { type: 'SCALE', value: 4 }, format: 'PNG' });
    layer.image = { format: 'PNG', scale: 4, base64: figma.base64Encode(bytes) };
  } else if (vectorSubpaths) {
    layer.vectorSubpaths = vectorSubpaths;
  } else if ('children' in node) {
    const clipsContent = 'clipsContent' in node ? node.clipsContent : false;
    const childClip = clipsContent
      ? { x: layer.transform.x, y: layer.transform.y, width: layer.transform.width, height: layer.transform.height, corners: layer.corners }
      : null;
    for (const child of node.children) {
      const childLayer = await serialise(child, origin, rasterize);
      if (childClip) childLayer.clipRect = childClip;
      layer.children.push(childLayer);
    }
  }

  return layer;
}

async function buildDocument(options) {
  const selection = figma.currentPage.selection;
  if (!selection.length) throw new Error('Select a frame or layer first.');

  const root = selection[0];
  const box = root.absoluteBoundingBox;
  const origin = { x: box.x, y: box.y };
  const layers = [];

  if (options.separateLayers && 'children' in root) {
    const rootClipsContent = 'clipsContent' in root ? root.clipsContent : false;
    const rootClipRect = rootClipsContent
      ? { x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height, corners: readCorners(root) }
      : null;
    for (const child of root.children) {
      const childLayer = await serialise(child, origin, options.rasterize);
      if (rootClipRect) childLayer.clipRect = rootClipRect;
      layers.push(childLayer);
    }
  } else {
    layers.push(await serialise(root, origin, options.rasterize));
  }

  return {
    schema: 'transfer.layer-exchange',
    version: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    source: { app: 'Figma', file: figma.root.name, page: figma.currentPage.name },
    composition: {
      create: options.newComp,
      name: root.name,
      width: Math.round(box.width),
      height: Math.round(box.height),
      frameRate: 30,
      duration: 10,
      pixelAspect: 1
    },
    layers: layers
  };
}

figma.ui.onmessage = async function (msg) {
  if (msg.type !== 'export') return;
  try {
    const doc = await buildDocument(msg.options);
    figma.ui.postMessage({ type: 'payload', doc: doc });
    figma.notify('Sent ' + doc.layers.length + ' layer(s) to After Effects.');
  } catch (err) {
    figma.notify(String(err.message || err), { error: true });
    figma.ui.postMessage({ type: 'error', message: String(err.message || err) });
  }
};