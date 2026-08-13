// Transfer.jsx - After Effects importer for the Transfer Layer Exchange (.tlx) format.
// Place in: (AE install)/Support Files/Scripts/ScriptUI Panels/Transfer.jsx
// The desktop app does NOT need to be running to import a .tlx file.

(function TransferImporter(thisObj) {
  var SCHEMA_VERSION = '1.0.0';
  var QUEUE = Folder.userData.fsName + '/Transfer/queue';

  function readJSON(file) {
    file.open('r');
    var raw = file.read();
    file.close();
    return eval('(' + raw + ')');
  }

  function newestQueued() {
    var folder = new Folder(QUEUE);
    if (!folder.exists) return null;
    var files = folder.getFiles('*.tlx');
    if (!files.length) return null;
    files.sort(function (a, b) { return b.modified.getTime() - a.modified.getTime(); });
    return files[0];
  }

  function toColor(c) { return [c.r / 255, c.g / 255, c.b / 255]; }

  function pickTopmostSolidFill(fills) {
    if (!fills || !fills.length) return null;
    for (var i = fills.length - 1; i >= 0; i--) {
      if (fills[i] && fills[i].type === 'SOLID') return fills[i];
    }
    return null; // only gradient fills present - not handled natively yet
  }

  function blendMode(name) {
    var map = {
      NORMAL: BlendingMode.NORMAL, MULTIPLY: BlendingMode.MULTIPLY, SCREEN: BlendingMode.SCREEN,
      OVERLAY: BlendingMode.OVERLAY, DARKEN: BlendingMode.DARKEN, LIGHTEN: BlendingMode.LIGHTEN,
      COLOR_DODGE: BlendingMode.COLOR_DODGE, COLOR_BURN: BlendingMode.COLOR_BURN,
      HARD_LIGHT: BlendingMode.HARD_LIGHT, SOFT_LIGHT: BlendingMode.SOFT_LIGHT,
      DIFFERENCE: BlendingMode.DIFFERENCE, EXCLUSION: BlendingMode.EXCLUSION
    };
    return map[name] || BlendingMode.NORMAL;
  }

  function writeBase64(layerData, comp) {
    var tmp = new File(Folder.temp.fsName + '/transfer_' + layerData.id.replace(/[^a-z0-9]/gi, '_') + '.png');
    // AE has no native base64 decoder: the desktop app writes PNG sidecars next
    // to the .tlx. If a sidecar exists we use it, otherwise the layer is drawn as a shape.
    var sidecar = new File(layerData.image.path || '');
    return sidecar.exists ? sidecar : (tmp.exists ? tmp : null);
  }

  function applyRoundness(shapeGroup, corners) {
    var r = Math.max(corners.topLeft, corners.topRight, corners.bottomLeft, corners.bottomRight);
    var rect = shapeGroup.property('ADBE Vector Shape - Rect');
    if (rect) rect.property('ADBE Vector Rect Roundness').setValue(r);
  }

  function applyShadows(layer, effects) {
    for (var i = 0; i < effects.length; i++) {
      var e = effects[i];

      if (e.type === 'DROP_SHADOW') {
        try {
          var fx = layer.property('ADBE Effect Parade').addProperty('ADBE Drop Shadow');
          fx.property('Shadow Color').setValue(toColor(e.color));
          fx.property('Opacity').setValue(Math.round((e.color.a == null ? 1 : e.color.a) * 255));
          var dist = Math.sqrt(e.offset.x * e.offset.x + e.offset.y * e.offset.y);
          var dir = (Math.atan2(e.offset.x, -e.offset.y) * 180) / Math.PI;
          fx.property('Direction').setValue(dir);
          fx.property('Distance').setValue(dist);
          fx.property('Softness').setValue(e.radius);
        } catch (err) {
          $.writeln('Transfer: drop shadow failed on "' + layer.name + '" - ' + err.toString());
        }

      } else if (e.type === 'INNER_SHADOW') {
        // Inner shadow uses AE's Layer Styles system (Layer > Layer Styles > Inner Shadow),
        // not the classic Effects panel. If your AE version names these properties
        // differently, this is skipped safely and everything else still imports.
        try {
          var ls = layer.layerStyle;
          ls.enabled = true;
          var inner = ls.innerShadow;
          inner.enabled = true;
          inner.color.setValue(toColor(e.color));
          inner.opacity.setValue(Math.round((e.color.a == null ? 1 : e.color.a) * 100));
          var idist = Math.sqrt(e.offset.x * e.offset.x + e.offset.y * e.offset.y);
          var iangle = (Math.atan2(e.offset.x, -e.offset.y) * 180) / Math.PI;
          inner.angle.setValue(iangle);
          inner.distance.setValue(idist);
          inner.size.setValue(e.radius);
        } catch (err) {
          $.writeln('Transfer: inner shadow failed on "' + layer.name + '" - ' + err.toString() +
            ' (try applying manually via Layer > Layer Styles > Inner Shadow)');
        }

      } else if (e.type === 'LAYER_BLUR' || e.type === 'BACKGROUND_BLUR') {
        try {
          var blur = layer.property('ADBE Effect Parade').addProperty('ADBE Gaussian Blur 2');
          blur.property('Blurriness').setValue(e.radius);
        } catch (err) {
          $.writeln('Transfer: blur failed on "' + layer.name + '" - ' + err.toString());
        }
      }
    }
  }

  function buildShapeLayer(comp, data) {
    var layer = comp.layers.addShape();
    layer.name = data.name;
    var contents = layer.property('ADBE Root Vectors Group');
    var group = contents.addProperty('ADBE Vector Group');
    var shape = group.property('ADBE Vectors Group');

    if (data.type === 'ELLIPSE') {
      var ellipse = shape.addProperty('ADBE Vector Shape - Ellipse');
      ellipse.property('ADBE Vector Ellipse Size').setValue([data.transform.width, data.transform.height]);
    } else {
      var rect = shape.addProperty('ADBE Vector Shape - Rect');
      rect.property('ADBE Vector Rect Size').setValue([data.transform.width, data.transform.height]);
      applyRoundness(shape, data.corners);
    }

    var fill = pickTopmostSolidFill(data.fills);
    if (fill && fill.color) {
      var f = shape.addProperty('ADBE Vector Graphic - Fill');
      f.property('ADBE Vector Fill Color').setValue(toColor(fill.color));
      f.property('ADBE Vector Fill Opacity').setValue((fill.opacity == null ? 1 : fill.opacity) * 100);
    }
    if (data.strokes && data.strokes.color) {
      var s = shape.addProperty('ADBE Vector Graphic - Stroke');
      s.property('ADBE Vector Stroke Color').setValue(toColor(data.strokes.color));
      s.property('ADBE Vector Stroke Width').setValue(data.strokes.weight);
    }
    return layer;
  }

  function buildVectorPathLayer(comp, data) {
    // Builds a REAL editable bezier shape from Figma's curve data, instead of
    // a rectangle stand-in. Uses the same property order (path, then fill,
    // then stroke) already proven to work in buildShapeLayer above.
    var layer = comp.layers.addShape();
    layer.name = data.name;
    var contents = layer.property('ADBE Root Vectors Group');
    var group = contents.addProperty('ADBE Vector Group');
    var shapeGroup = group.property('ADBE Vectors Group');

    for (var s = 0; s < data.vectorSubpaths.length; s++) {
      var sp = data.vectorSubpaths[s];
      var pathItem = shapeGroup.addProperty('ADBE Vector Shape - Group');
      var vertices = [], inTangents = [], outTangents = [];
      for (var p = 0; p < sp.points.length; p++) {
        var pt = sp.points[p];
        vertices.push([pt.x, pt.y]);
        inTangents.push([pt.inX, pt.inY]);
        outTangents.push([pt.outX, pt.outY]);
      }
      var shapeVal = new Shape();
      shapeVal.vertices = vertices;
      shapeVal.inTangents = inTangents;
      shapeVal.outTangents = outTangents;
      shapeVal.closed = sp.closed;
      pathItem.property('ADBE Vector Shape').setValue(shapeVal);
    }

    var fill = pickTopmostSolidFill(data.fills);
    if (fill && fill.color) {
      var f = shapeGroup.addProperty('ADBE Vector Graphic - Fill');
      f.property('ADBE Vector Fill Color').setValue(toColor(fill.color));
      f.property('ADBE Vector Fill Opacity').setValue((fill.opacity == null ? 1 : fill.opacity) * 100);
    }
    if (data.strokes && data.strokes.color) {
      var st = shapeGroup.addProperty('ADBE Vector Graphic - Stroke');
      st.property('ADBE Vector Stroke Color').setValue(toColor(data.strokes.color));
      st.property('ADBE Vector Stroke Width').setValue(data.strokes.weight);
    }
    return layer;
  }

  function buildTextLayer(comp, data) {
    var layer = comp.layers.addText(data.text.characters);
    var doc = layer.property('Source Text').value;
    doc.fontSize = data.text.fontSize;
    doc.applyFill = true;
    if (data.fills && data.fills[0] && data.fills[0].color) doc.fillColor = toColor(data.fills[0].color);
    layer.property('Source Text').setValue(doc);
    layer.name = data.name;
    return layer;
  }

  function roundedRectMaskVertices(rect) {
    // Same 8-vertex kappa-bezier rounded-rect construction verified independently
    // before this was integrated. rect is in the same absolute/origin-relative
    // space as every transform in this file.
    var k = 0.5522847498;
    var fx = rect.x, fy = rect.y, fw = rect.width, fh = rect.height;
    var c = rect.corners || { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 };
    var tl = c.topLeft, tr = c.topRight, br = c.bottomRight, bl = c.bottomLeft;
    return [
      { x: fx + tl, y: fy, inX: -tl * k, inY: 0, outX: 0, outY: 0 },
      { x: fx + fw - tr, y: fy, inX: 0, inY: 0, outX: tr * k, outY: 0 },
      { x: fx + fw, y: fy + tr, inX: 0, inY: -tr * k, outX: 0, outY: 0 },
      { x: fx + fw, y: fy + fh - br, inX: 0, inY: 0, outX: 0, outY: br * k },
      { x: fx + fw - br, y: fy + fh, inX: br * k, inY: 0, outX: 0, outY: 0 },
      { x: fx + bl, y: fy + fh, inX: 0, inY: 0, outX: -bl * k, outY: 0 },
      { x: fx, y: fy + fh - bl, inX: 0, inY: bl * k, outX: 0, outY: 0 },
      { x: fx, y: fy + tl, inX: 0, inY: 0, outX: 0, outY: -tl * k }
    ];
  }

  function applyClipMask(layer, data) {
    // Only applied to shape/vector-path layers, where we know the exact local
    // coordinate convention (centered at the layer's own bbox center). Text and
    // image layers use different anchor conventions internally, so masking
    // those is skipped for now rather than risk misaligning them.
    if (!data.clipRect) return;
    if (data.type === 'TEXT' || data.image) return;
    try {
      var childCenterX = data.transform.x + data.transform.width / 2;
      var childCenterY = data.transform.y + data.transform.height / 2;
      var verts = roundedRectMaskVertices(data.clipRect);
      var vertices = [], inTangents = [], outTangents = [];
      for (var i = 0; i < verts.length; i++) {
        var v = verts[i];
        vertices.push([v.x - childCenterX, v.y - childCenterY]);
        inTangents.push([v.inX, v.inY]);
        outTangents.push([v.outX, v.outY]);
      }
      var maskShape = new Shape();
      maskShape.vertices = vertices;
      maskShape.inTangents = inTangents;
      maskShape.outTangents = outTangents;
      maskShape.closed = true;

      var maskProp = layer.property('ADBE Mask Parade').addProperty('ADBE Mask Atom');
      maskProp.property('ADBE Mask Shape').setValue(maskShape);
      maskProp.maskMode = MaskMode.ADD;
    } catch (err) {
      $.writeln('Transfer: clip mask failed on "' + layer.name + '" - ' + err.toString());
    }
  }

  function place(layer, comp, data) {
    var t = data.transform;
    var cx = t.x + t.width / 2;
    var cy = t.y + t.height / 2;
    layer.property('Position').setValue([cx, cy]);
    if (t.rotation) layer.property('Rotation').setValue(-t.rotation);
    layer.property('Opacity').setValue(Math.round((data.opacity == null ? 1 : data.opacity) * 100));
    layer.blendingMode = blendMode(data.blendMode);
    layer.enabled = data.visible !== false;
    applyShadows(layer, data.effects || []);
    applyClipMask(layer, data);
  }

  function importLayer(comp, data, project) {
    var layer;
    if (data.image) {
      var file = writeBase64(data, comp);
      if (file) {
        var io = new ImportOptions(file);
        layer = comp.layers.add(project.importFile(io));
        layer.property('Scale').setValue([100 / (data.image.scale || 1), 100 / (data.image.scale || 1)]);
        layer.name = data.name;
      } else {
        layer = buildShapeLayer(comp, data);
      }
    } else if (data.type === 'TEXT' && data.text) {
      layer = buildTextLayer(comp, data);
    } else if (data.vectorSubpaths && data.vectorSubpaths.length) {
      try {
        layer = buildVectorPathLayer(comp, data);
      } catch (err) {
        $.writeln('Transfer: vector path build failed for "' + data.name + '", using rectangle fallback - ' + err.toString());
        layer = buildShapeLayer(comp, data);
      }
    } else {
      layer = buildShapeLayer(comp, data);
    }
    place(layer, comp, data);

    if (data.children && data.children.length) {
      for (var i = 0; i < data.children.length; i++) {
        var child = importLayer(comp, data.children[i], project);
        child.parent = layer;
      }
    }
    return layer;
  }

  function importDocument(doc) {
    if (doc.schema !== 'transfer.layer-exchange') throw new Error('Not a Transfer .tlx document.');
    if (doc.version.split('.')[0] !== SCHEMA_VERSION.split('.')[0]) throw new Error('Incompatible schema version: ' + doc.version);

    app.beginUndoGroup('Transfer: import ' + doc.composition.name);
    var project = app.project || app.newProject();
    var comp = null;

    if (doc.composition.create || !(app.project.activeItem instanceof CompItem)) {
      comp = project.items.addComp(
        doc.composition.name,
        doc.composition.width,
        doc.composition.height,
        doc.composition.pixelAspect || 1,
        doc.composition.duration || 10,
        doc.composition.frameRate || 30
      );
      comp.openInViewer();
    } else {
      comp = app.project.activeItem;
    }

    for (var i = 0; i < doc.layers.length; i++) importLayer(comp, doc.layers[i], project);
    app.endUndoGroup();
    return comp;
  }

  function pickAndImport() {
    var file = File.openDialog('Select a Transfer .tlx file', '*.tlx;*.json');
    if (!file) return;
    try { var c = importDocument(readJSON(file)); alert('Imported ' + c.numLayers + ' layer(s) into "' + c.name + '".'); }
    catch (e) { alert('Transfer import failed: ' + e.toString()); }
  }

  function importLatest() {
    var file = newestQueued();
    if (!file) { alert('No queued transfers found in:\n' + QUEUE); return; }
    try { var c = importDocument(readJSON(file)); alert('Imported "' + c.name + '" (' + c.numLayers + ' layers).'); }
    catch (e) { alert('Transfer import failed: ' + e.toString()); }
  }

  // ---- Auto-import: polls the queue folder every 1.5s and imports any
  // .tlx file it hasn't seen yet, with no button click required. ----
  if (!$.global.__transferSeen) $.global.__transferSeen = {};
  if (typeof $.global.__transferPollActive === 'undefined') $.global.__transferPollActive = false;

  function markExistingAsSeen() {
    var folder = new Folder(QUEUE);
    if (!folder.exists) return;
    var files = folder.getFiles('*.tlx');
    for (var i = 0; i < files.length; i++) $.global.__transferSeen[files[i].fsName] = true;
  }

  function pollQueueOnce() {
    if (!$.global.__transferPollActive) return;
    try {
      var folder = new Folder(QUEUE);
      if (folder.exists) {
        var files = folder.getFiles('*.tlx');
        files.sort(function (a, b) { return a.modified.getTime() - b.modified.getTime(); });
        for (var i = 0; i < files.length; i++) {
          var f = files[i];
          if (!$.global.__transferSeen[f.fsName]) {
            $.global.__transferSeen[f.fsName] = true;
            try {
              var c = importDocument(readJSON(f));
              // Non-blocking heads-up instead of a modal alert, so it doesn't interrupt animation work.
              $.writeln('Transfer: auto-imported "' + c.name + '" (' + c.numLayers + ' layers).');
            } catch (e) {
              $.writeln('Transfer: auto-import FAILED for ' + f.fsName + ' - ' + e.toString());
            }
          }
        }
      }
    } catch (e) {
      $.writeln('Transfer: poll error - ' + e.toString());
    }
    if ($.global.__transferPollActive) {
      app.scheduleTask('$.global.__transferPollTick()', 1500, false);
    }
  }
  $.global.__transferPollTick = pollQueueOnce;

  function setAutoImport(on, statusText) {
    $.global.__transferPollActive = on;
    if (on) {
      markExistingAsSeen(); // don't re-import everything from tonight's testing
      statusText.text = 'Auto-import: ON (checking every 1.5s)';
      app.scheduleTask('$.global.__transferPollTick()', 1500, false);
    } else {
      statusText.text = 'Auto-import: OFF';
    }
  }

  var panel = (thisObj instanceof Panel) ? thisObj : new Window('palette', 'Transfer', undefined, { resizeable: true });
  panel.orientation = 'column';
  panel.alignChildren = ['fill', 'top'];
  panel.spacing = 6;
  panel.margins = 12;
  panel.add('statictext', undefined, 'Transfer ' + SCHEMA_VERSION);

  var statusText = panel.add('statictext', undefined, 'Auto-import: OFF');
  var autoBtn = panel.add('button', undefined, 'Turn auto-import ON');
  autoBtn.onClick = function () {
    var turningOn = !$.global.__transferPollActive;
    setAutoImport(turningOn, statusText);
    autoBtn.text = turningOn ? 'Turn auto-import OFF' : 'Turn auto-import ON';
  };

  panel.add('button', undefined, 'Import latest transfer').onClick = importLatest;
  panel.add('button', undefined, 'Open .tlx file...').onClick = pickAndImport;

  if (panel instanceof Window) { panel.center(); panel.show(); } else { panel.layout.layout(true); }
})(this);