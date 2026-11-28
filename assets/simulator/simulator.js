/* Urban360 Capture Simulator: the Capture Tool's workflow on pre-captured data.
 *
 * The tool keeps two copies of its settings, as the plugin does: what the fields show
 * (staged) and what the level has (applied). Apply Settings copies one to the other,
 * Setup & Verify checks the applied copy with the plugin's own problem codes, and Play
 * "captures" by revealing the stored images of point 000742 for the applied weather.
 */
(function () {
  'use strict';

  const DATA = window.U360_DATA;
  const PANO = window.U360_PANO;
  const NODE = DATA.node;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  const WEATHER = { none: 'None', rain: 'Rain', snow: 'Snow', fog: 'Fog' };
  const WEATHER_WORD = { none: 'Clear', rain: 'Rain', snow: 'Snow', fog: 'Fog' };
  const CHANNELS = { color: 'Color', depth: 'Depth', normal: 'Normal', semantic: 'Semantic' };
  const FILES = { color: 'pos5_color.exr', depth: 'pos5_depth.exr', normal: 'pos5_normal.exr', semantic: 'pos5_semantic.png' };

  const PRESET_DESC = {
    'Outdoor (v2)': "The standard outdoor capture, made the same way as the published v2 dataset. The plugin replaces the level's sky and lights with its own sun, sky and weather, writes colour at a fixed exposure, places points along road splines, and shoots stereo at eye height (160 cm). Use it whenever new images must match v1 or v2 data.",
    Custom: 'Some values differ from every preset. The run uses exactly what the pages show. Pick a preset to start again from its values.',
  };

  // DT_SemanticCategories (ID = Cityscapes trainId + 1)
  const CATEGORIES = [
    [0, 'Unlabeled', [0, 0, 0]], [1, 'Road', [128, 64, 128]], [2, 'Sidewalk', [244, 35, 232]],
    [3, 'Building', [70, 70, 70]], [4, 'Wall', [102, 102, 156]], [5, 'Fence', [190, 153, 153]],
    [6, 'Pole', [153, 153, 153]], [7, 'TrafficLight', [250, 170, 30]], [8, 'TrafficSign', [220, 220, 0]],
    [9, 'Vegetation', [107, 142, 35]], [10, 'Terrain', [152, 251, 152]], [11, 'Sky', [70, 130, 180]],
    [12, 'Person', [220, 20, 60]], [13, 'Vehicle', [0, 0, 142]], [14, 'Ground', [81, 0, 81]],
  ];
  const CAT_BY_RGB = new Map(CATEGORIES.map(([id, name, c]) => [(c[0] << 16) | (c[1] << 8) | c[2], { id, name, c }]));

  const HELP = {
    env: ['Help: Environment', [
      'This page sets what the world looks like when you capture.',
      'Light source: Plugin environment is the outdoor choice. The tool hides the level\u2019s sun, sky light, sky and fog and lights every level with the same Lighting Standard, under the time of day and weather you pick.',
      'Time of day and weather: Choosing in the two dropdowns does not change the level. Apply Settings writes the choice into it.',
      'Readout: Measured from the level itself, not copied from the dropdowns. Fog visibility is 300 m for the fog sample.',
      'Level Sky & Lights lists the level\u2019s own sky and light actors that the capture hides.']],
    points: ['Help: Points', [
      'A capture point is one spot where the tool takes a full 360 degree photo set. This page creates them and controls which ones still need shooting.',
      'Place Road Spline drops a curve in front of your viewport camera. Generate Points fills every unlocked spline at Spline Spacing (500 cm).',
      'Next Play shows how many points the next Play shoots. Target All ticks every point, Skip All clears them, and Point List shows and edits them one by one.',
      'Renumber IDs renumbers the points after asking first. Export Points and Import Points read and write point lists as CSV.']],
    capture: ['Help: Capture', [
      'What is written at each point, and where.',
      'Env Name names the folder the run writes into, under Folder. If it names a time of day or weather (Day_Clear, Day_Rain), Setup & Verify checks it matches the applied one (S012).',
      'Start Index is the first point number a run shoots. Colour exposure is Fixed (v1, v2) for this sample.',
      'Capture: Stereo renders twice, once per eye, for stereo depth training. Mono renders once, in about half the time.',
      'RGB, Depth, Normal, Semantic select the outputs. Capture Count chooses Single (1) or Group (9) at Local Step (10 cm).']],
  };

  const EDITOR_ONLY = {
    spline: 'In the editor this adds a road spline to draw along a street. The simulator uses a level that already has its points.',
    estimate: 'In the editor this estimates how many points the splines will give. The DTW level has 803.',
    clear: 'In the editor this removes the generated points. The simulator keeps its one point.',
    generate: 'In the editor this lays points along every road spline. The simulator uses one of them, 000742.',
    renumber: 'In the editor this renumbers the selected or all points after asking first.',
    export: 'In the editor this writes all capture points to a CSV under the output folder.',
    import: 'In the editor this reads a capture-point CSV into the level.',
  };

  // ---------- state ----------
  const DEFAULTS = {
    envName: 'Day_Clear', startIndex: 1, rootPath: 'D:/datasets',
    tod: 'day', weather: 'none', stereo: 'Stereo', count: 'single',
    modes: { color: true, depth: true, normal: true, semantic: true },
  };
  let staged, applied, target, verifiedKey, captured, capturing, visited, presetDone, verifyState;
  let vpMode = 'scene', channel = 'color', view = 'sphere';

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const keyOf = () => JSON.stringify([applied, target]);
  const isDirty = () => JSON.stringify(staged) !== JSON.stringify(applied);
  const derivePreset = () => (staged.stereo === 'Mono' ? 'Custom' : 'Outdoor (v2)');

  // ---------- images and pixel data ----------
  const pixels = {};
  let viewer;

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not load ' + src.slice(0, 40)));
      img.src = src;
    });
  }

  function readPixels(img) {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data };
  }

  async function loadAll() {
    const keys = Object.keys(PANO);
    const imgs = await Promise.all(keys.map((k) => loadImage(PANO[k])));
    keys.forEach((k, i) => {
      if (k !== 'depth_data') viewer.addTexture(k, imgs[i], k === 'semantic');
      if (k === 'depth_data' || k === 'semantic' || k === 'normal' || k.startsWith('color_')) pixels[k] = readPixels(imgs[i]);
    });
  }

  function sample(key, u, v) {
    const p = pixels[key];
    const x = Math.min(p.w - 1, Math.floor(u * p.w)), y = Math.min(p.h - 1, Math.floor(v * p.h));
    const i = (y * p.w + x) * 4;
    return [p.d[i], p.d[i + 1], p.d[i + 2]];
  }

  function semanticShares() {
    const p = pixels.semantic, counts = new Map();
    for (let i = 0; i < p.d.length; i += 4) {
      const k = (p.d[i] << 16) | (p.d[i + 1] << 8) | p.d[i + 2];
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const total = p.w * p.h;
    return [...counts.entries()].map(([k, n]) => ({ cat: CAT_BY_RGB.get(k), pct: 100 * n / total }))
      .filter((e) => e.cat).sort((a, b) => b.pct - a.pct);
  }

  // ---------- small UI helpers ----------
  function toast(text, kind) {
    const t = document.createElement('div');
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.textContent = text;
    $('#toasts').appendChild(t);
    setTimeout(() => t.classList.add('out'), 4200);
    setTimeout(() => t.remove(), 4700);
  }

  function openDialog(title, html) {
    $('#dlgTitle').textContent = title;
    $('#dlgBody').innerHTML = html;
    $('#dialog').hidden = false;
    $('#dlgClose').focus();
  }
  function closeDialog() { $('#dialog').hidden = true; }

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const condLabel = (s) => `${s.tod === 'day' ? 'Day' : 'Night'} / ${WEATHER[s.weather]}`;
  const fmtSize = (b) => b >= 1e6 ? (b / 1048576).toFixed(1) + ' MB' : b >= 1e3 ? Math.round(b / 1024) + ' KB' : b + ' B';

  function manifestRow(weather) {
    const [head, row] = DATA.manifests[weather].split(/\r?\n/);
    const keys = head.split(','), vals = row.split(',');
    return Object.fromEntries(keys.map((k, i) => [k, vals[i]]));
  }

  // ---------- Setup & Verify: the plugin's checks, in its own words ----------
  function checkEnvName(name) {
    const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_\-]+/).filter(Boolean);
    const todMap = { day: ['day', 'Day'], daytime: ['day', 'Day'], night: ['night', 'Night'], nighttime: ['night', 'Night'] };
    const weatherMap = {
      clear: ['none', 'None'], sunny: ['none', 'None'],
      rain: ['rain', 'Rain'], rainy: ['rain', 'Rain'],
      snow: ['snow', 'Snow'], snowy: ['snow', 'Snow'],
      fog: ['fog', 'Fog'], foggy: ['fog', 'Fog'],
      cloudy: ['cloudy', 'Cloudy'], overcast: ['cloudy', 'Cloudy'],
    };
    const saidTime = [], saidWeather = [];
    let timeMatches = false, weatherMatches = false, saidCloudy = false;
    for (const w of words) {
      if (todMap[w]) {
        if (!saidTime.includes(w)) saidTime.push(w);
        if (todMap[w][0] === applied.tod) timeMatches = true;
      }
      if (weatherMap[w]) {
        if (!saidWeather.includes(w)) saidWeather.push(w);
        if (weatherMap[w][0] === applied.weather) weatherMatches = true;
        if (weatherMap[w][1] === 'Cloudy') saidCloudy = true;
      }
    }
    const problems = [];
    if (saidTime.length && !timeMatches) {
      problems.push(`the name says ${saidTime.join('/')} but the time of day is ${applied.tod === 'day' ? 'Day' : 'Night'}`);
    }
    if (saidWeather.length && !weatherMatches) {
      const wLabel = applied.weather === 'none' ? 'None (clear)' : WEATHER[applied.weather];
      let p = `the name says ${saidWeather.join('/')} but the weather is ${wLabel}`;
      if (saidCloudy) p += ' (the Weather list has no Cloudy, so rename the run)';
      problems.push(p);
    }
    let msg = problems.join(', and ');
    if (msg) msg = msg[0].toUpperCase() + msg.slice(1);
    return msg;
  }

  function runChecks() {
    const out = [];
    if (isDirty()) {
      out.push(['S002', 'Block', 'Settings have unapplied changes',
        "Click 'Apply Settings *' first. Until then the level keeps its previous light source, time of day, weather and calibration values."]);
    }
    if (!Object.values(staged.modes).some(Boolean)) {
      out.push(['S003', 'Block', 'No image type is selected',
        'Tick at least one of RGB, Depth, Normal or Semantic on the Capture page.']);
    }
    if (!applied.rootPath.trim()) {
      out.push(['S004', 'Block', 'Output folder is not set',
        'Choose a folder with Browse on the Capture page, then press Apply Settings.']);
    }
    if (!target || applied.startIndex > Number(NODE)) {
      const skipped = target ? 0 : 1;
      const beforeStart = target && applied.startIndex > Number(NODE) ? 1 : 0;
      out.push(['S007', 'Block', 'No capture point is waiting to be shot',
        `Of 1 point(s), ${skipped} are skipped (Capture Target cleared) and ${beforeStart} come before Start Index ${applied.startIndex}. Use Target All on the Points page, or lower Start Index on the Capture page.`]);
    }
    const why = checkEnvName(staged.envName);
    if (why) {
      out.push(['S012', 'Block', `Env Name "${staged.envName.trim()}" names a different condition`,
        `${why}. The run writes into a folder named after Env Name, so these images would be filed under the wrong condition. Change Env Name on the Capture page, or choose the time of day and weather it names and press Apply Settings.`]);
    }
    return out;
  }

  // ---------- rendering the tool ----------
  function syncFields() {
    $('#envName').value = staged.envName;
    $('#startIndex').value = staged.startIndex;
    $('#rootPath').value = staged.rootPath;
    $('#tod').value = staged.tod;
    $('#weather').value = staged.weather;
    $('#fogVis').value = '300';
    $('#stereo').value = staged.stereo;
    $('#count').value = staged.count;
    $$('[data-mode]').forEach((c) => { c.checked = staged.modes[c.dataset.mode]; });
    $('#ctTarget').checked = target;
    $('#plTarget').checked = target;
  }

  function refresh() {
    const dirty = isDirty();
    const apply = $('#btnApply');
    apply.textContent = dirty ? 'Apply Settings *' : 'Apply Settings';
    apply.classList.toggle('is-dirty', dirty);
    apply.disabled = !dirty;

    const preset = derivePreset();
    $('#preset').value = preset;
    $('#presetDesc').textContent = PRESET_DESC[preset];

    $('#fogVisRow').hidden = staged.weather !== 'fog';

    const m = applied.modes;
    const chanStr = ['color', 'depth', 'normal', 'semantic'].filter((k) => m[k]).map((k) => k[0].toUpperCase()).join('+') || '(no channels)';
    const envPending = staged.weather !== applied.weather || staged.tod !== applied.tod;
    const ptsTarget = target && applied.startIndex <= Number(NODE) ? 1 : 0;
    $('#statusLine').textContent =
      `${preset} | ${condLabel(applied)}${envPending ? ' *' : ''} | fixed exposure | ${ptsTarget}/1 pts | ${applied.stereo} 1920 | 160 cm | ${chanStr}${dirty ? ' | unapplied changes' : ''}`;

    $('#envStateName').textContent = condLabel(applied);
    $('#envStateTag').textContent = envPending ? `(staged: ${condLabel(staged)})` : '';
    $('#envStateTag').classList.toggle('warn', envPending);

    const mf = manifestRow(applied.weather);
    const sun = /sun=([\d.]+)@(-?\d+)\/(-?\d+)/.exec(mf.RenderParams);
    const skyl = /skyl=([\d.]+)/.exec(mf.RenderParams);
    const fog = /fog=([\d.]+)/.exec(mf.RenderParams);
    const fogvis = /fogvis=([\d.]+)/.exec(mf.RenderParams);
    let detailsHtml = '';
    if (fog) detailsHtml += `<div><span>Fog density</span><b>${fog[1]}</b><em>from applied level</em></div>`;
    if (applied.weather === 'fog' && fogvis) detailsHtml += `<div><span>Fog visibility</span><b>${fogvis[1]} m</b><em>medium preset</em></div>`;
    if (skyl) detailsHtml += `<div><span>Sky light</span><b>${skyl[1]}</b><em>multiplier on standard</em></div>`;
    if (sun) detailsHtml += `<div><span>Sun</span><b>${sun[1]}</b><em>elevation ${sun[2]}&deg;, azimuth ${sun[3]}&deg;</em></div>`;
    detailsHtml += '<p>Read from the applied manifest RenderParams.</p>';
    $('#details').innerHTML = detailsHtml;

    const skipped = target ? 0 : 1;
    const beforeStart = target && applied.startIndex > Number(NODE) ? 1 : 0;
    const aside = [];
    if (skipped > 0) aside.push(`${skipped} skipped`);
    if (beforeStart > 0) aside.push(`${beforeStart} before Start Index`);
    $('#nextPlay').textContent = `Next Play: ${ptsTarget} of 1 points` + (aside.length ? `  (${aside.join(', ')})` : '');

    $('#localStep').classList.toggle('dim', staged.count !== 'group');
    $('#localStep').title = staged.count === 'group' ? 'Distance between the nine nodes of a group. Used only by Group (9).' : 'Used only by Group (9).';
    $('#resTip').title = staged.stereo === 'Mono'
      ? 'File: 1920 x 960'
      : 'File: 1920 x 1920 (left eye on top, right eye below, 1920 x 960 each)';

    const vb = $('#btnVerify');
    vb.classList.toggle('ok', verifyState === 'ok');
    vb.classList.toggle('err', verifyState === 'err');
    vb.textContent = verifyState === 'ok' ? 'Verified' : verifyState === 'err' ? 'Issues found' : 'Setup & Verify';

    $('#btnPlay').disabled = capturing;
    $('#btnStop').disabled = !capturing;
    $$('[data-vp="output"]')[0].disabled = !captured;
    updateSteps();
  }

  // ---------- stepper ----------
  const STEP_HINT = {
    open: 'Open: the Urban360 toolbar button opens the Urban360 tab next to Details. It is already open on the right.',
    preset: 'Preset: start from Outdoor (v2) in the header dropdown. Click or open the Preset selector to confirm.',
    env: 'Environment: check Light source (Plugin environment) and choose Time of day and Weather. Changes apply when you press Apply Settings.',
    points: 'Points: in the editor you lay points along a road spline. Here point 000742 is ready; keep its Capture Target ticked.',
    capture: 'Capture: set Env Name, Folder, Capture (Stereo/Mono), channels, and Capture Count.',
    verify: 'Verify: press Apply Settings *, then Setup & Verify to check the level with the plugin\u2019s problem codes.',
    play: 'Play: press the green Play button on the toolbar to capture.',
  };

  function stepDone(s) {
    switch (s) {
      case 'open': return true;
      case 'preset': return presetDone;
      case 'env': case 'points': case 'capture': return visited.has(s);
      case 'verify': return verifiedKey === keyOf() && !isDirty();
      case 'play': return !!captured;
    }
    return false;
  }

  function updateSteps() {
    const order = ['open', 'preset', 'env', 'points', 'capture', 'verify', 'play'];
    const next = order.find((s) => !stepDone(s));
    $$('#stepper li').forEach((li) => {
      const s = li.dataset.step;
      li.classList.toggle('done', stepDone(s));
      li.classList.toggle('current', s === next);
    });
    $('#stepHint').textContent = next ? STEP_HINT[next]
      : 'Done. Switch channels above the viewport, point at the image to read the stored values, or change the weather and capture again.';
  }

  function goStep(s) {
    if (s === 'preset') { flash('#preset'); $('#preset').focus(); }
    if (['env', 'points', 'capture'].includes(s)) showPage(s);
    if (s === 'verify') { flash('#btnApply'); flash('#btnVerify'); }
    if (s === 'play') flash('#btnPlay');
    $('#app').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function flash(sel) {
    const el = $(sel);
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }

  function showPage(p) {
    $$('.tool-tab').forEach((t) => t.classList.toggle('is-on', t.dataset.page === p));
    $$('.tool-page').forEach((pg) => { pg.hidden = pg.dataset.page !== p; });
    visited.add(p);
    refresh();
  }

  // ---------- viewport ----------
  function textureKey() {
    if (vpMode === 'scene') return 'color_' + applied.weather;
    return channel === 'color' ? 'color_' + captured.weather : channel;
  }

  function updateViewport(animate) {
    const out = vpMode === 'output';
    $$('[data-vp]').forEach((b) => b.classList.toggle('is-on', b.dataset.vp === vpMode));
    $('#chanBar').hidden = !out;
    if (out) {
      $$('[data-chan]').forEach((b) => {
        b.hidden = !captured.modes[b.dataset.chan];
        b.classList.toggle('is-on', b.dataset.chan === channel);
      });
    }
    const fileBtn = $('[data-view="file"]');
    fileBtn.hidden = !out;
    fileBtn.disabled = out && channel !== 'color';
    fileBtn.title = channel === 'color' ? 'The image file as written' : 'Shown for Color';
    if (view === 'file' && (!out || channel !== 'color')) view = 'sphere';
    $$('[data-view]').forEach((b) => b.classList.toggle('is-on', b.dataset.view === view));

    const isFile = view === 'file';
    $('#fileView').hidden = !isFile;
    $('#pano').style.visibility = isFile ? 'hidden' : 'visible';
    $('#vpHint').hidden = isFile || view === 'flat';
    if (isFile) {
      $('#fileImg').src = `assets/simulator/pano/color_${captured.weather}_stereo.jpg`;
      $('#fileCap').innerHTML = captured.stereo === 'Mono'
        ? 'Mono writes one panorama, W &times; W/2, from the rig center. The captures in this simulator are stereo, shown here as written.'
        : `${NODE}_pos5_color.exr is one W &times; W image (here 1920 &times; 1920): the left eye on top, the right eye below, each a 2:1 panorama.`;
    } else {
      viewer.setMode(view);
      viewer.show(textureKey(), animate);
    }

    const cond = out ? `${captured.tod === 'day' ? 'Day' : 'Night'} / ${WEATHER[captured.weather]}` : condLabel(applied);
    $('#vpBadge').innerHTML = out
      ? `<b>Output</b> ${CHANNELS[channel]} &middot; ${cond} &middot; ${NODE}`
      : `<b>Scene</b> ${cond} &middot; point ${NODE}`;
    updateLegend();
    $('#readout').textContent = out && !isFile ? 'Point at the image to read the stored value.' : '';
  }

  function updateLegend() {
    const lg = $('#legend');
    if (vpMode !== 'output' || view === 'file') { lg.hidden = true; return; }
    lg.hidden = false;
    if (channel === 'depth') {
      const far = DATA.depthFar, pos = (d) => 100 * Math.log1p(d) / Math.log1p(far);
      const ticks = [1, 5, 20, far].map((d) => `<span style="left:${pos(d)}%">${d === far ? far + '+' : d} m</span>`).join('');
      lg.innerHTML = `<div class="lg-title">Depth: distance along the ray</div><div class="lg-bar" style="background:linear-gradient(90deg,${DATA.depthStops.join(',')})"></div><div class="lg-ticks">${ticks}</div><div class="lg-note">black = sky (no surface; stored as 65504)</div>`;
    } else if (channel === 'semantic') {
      lg.innerHTML = `<div class="lg-title">Semantic categories in this view</div><div class="lg-chips">` +
        semanticShares().map((e) => `<span><i style="background:rgb(${e.cat.c.join(',')})"></i>${e.cat.name} <em>${e.pct < 0.1 ? '<0.1' : e.pct.toFixed(1)}%</em></span>`).join('') + '</div>';
    } else if (channel === 'normal') {
      lg.innerHTML = '<div class="lg-title">Normal: unit surface vector</div><div class="lg-note">shown as RGB = 0.5 &times; (x, y, z) + 0.5 &middot; black = no valid normal (A = 0)</div>';
    } else {
      const fogNote = captured && captured.weather === 'fog' ? ' &middot; visibility 300 m' : '';
      lg.innerHTML = `<div class="lg-title">Color</div><div class="lg-note">stored as linear EXR; shown in sRGB${fogNote}</div>`;
    }
  }

  function onPointer(e) {
    if (vpMode !== 'output' || view === 'file' || !captured) return;
    const r = $('#pano').getBoundingClientRect();
    const hit = viewer.lookup(e.clientX - r.left, e.clientY - r.top);
    if (!hit) { $('#readout').textContent = ''; return; }
    const az = ((hit.u - 0.5) * 360).toFixed(1), el = ((0.5 - hit.v) * 180).toFixed(1);
    let val;
    if (channel === 'depth') {
      const [hi, lo] = sample('depth_data', hit.u, hit.v), cm = hi * 256 + lo;
      val = cm === 65535 ? 'Sky: no surface (stored as 65504)' : cm === 65534 ? 'Depth > 655 m' : `Depth ${(cm / 100).toFixed(2)} m`;
    } else if (channel === 'semantic') {
      const c = sample('semantic', hit.u, hit.v), cat = CAT_BY_RGB.get((c[0] << 16) | (c[1] << 8) | c[2]);
      val = cat ? `${cat.name} (ID ${cat.id})` : `Color ${c.join(', ')}`;
    } else if (channel === 'normal') {
      const c = sample('normal', hit.u, hit.v);
      val = c[0] + c[1] + c[2] === 0 ? 'No valid normal (A = 0)'
        : 'Normal (' + c.map((x) => (x / 255 * 2 - 1).toFixed(2)).join(', ') + ')';
    } else {
      const c = sample('color_' + captured.weather, hit.u, hit.v);
      val = `sRGB ${c.join(', ')}`;
    }
    $('#readout').textContent = `azimuth ${az}\u00B0, elevation ${el}\u00B0  \u2502  ${val}`;
  }

  // ---------- capture ----------
  let capTimer = null;

  function play() {
    if (capturing) return;
    if (verifiedKey !== keyOf() || isDirty()) {
      toast('Run Setup & Verify first. Besides checking the level, it sets the level up so that Play captures instead of playing.', 'warn');
      flash('#btnVerify');
      return;
    }
    const modes = Object.keys(CHANNELS).filter((k) => applied.modes[k]);
    const steps = ['Waiting for the world and shaders', ...modes.map((k) => `${CHANNELS[k]} pass` + (applied.stereo === 'Stereo' ? ' (left and right eye)' : '')), 'Writing files and manifest'];
    capturing = true;
    $('#capNode').textContent = NODE;
    $('#capSteps').innerHTML = steps.map((s) => `<li>${s}</li>`).join('');
    $('#capOverlay').hidden = false;
    refresh();
    let i = 0;
    const lis = $$('#capSteps li');
    const tick = () => {
      lis.forEach((li, j) => { li.className = j < i ? 'done' : j === i ? 'now' : ''; });
      $('#capBar').style.width = (100 * i / steps.length) + '%';
      if (i === steps.length) { finish(); return; }
      i += 1;
      capTimer = setTimeout(tick, i === 1 ? 900 : 650);
    };
    tick();
  }

  function finish() {
    capturing = false;
    capTimer = null;
    $('#capOverlay').hidden = true;
    captured = { ...clone(applied), runAt: new Date() };
    vpMode = 'output';
    channel = Object.keys(CHANNELS).find((k) => captured.modes[k]);
    updateViewport(true);
    renderOutputs();
    refresh();
    toast(`Captured 1 point into ${captured.rootPath}/${captured.envName}. The output folder is listed below the simulator.`, 'ok');
  }

  function stop() {
    if (!capturing) return;
    clearTimeout(capTimer);
    capturing = false;
    $('#capOverlay').hidden = true;
    refresh();
    toast(`Stopped. ${NODE} did not finish, so it is left out of the manifest; the run report gives the Start Index to resume from.`, 'warn');
  }

  function renderOutputs() {
    const c = captured, sz = DATA.sizes[c.weather];
    const t = c.runAt, p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${t.getFullYear()}${p2(t.getMonth() + 1)}${p2(t.getDate())}-${p2(t.getHours())}${p2(t.getMinutes())}${p2(t.getSeconds())}`;
    const files = [[`${NODE}_manifest.csv`, sz['manifest.csv'], 'one row per position: pose, exposure, render settings']]
      .concat(Object.keys(CHANNELS).filter((k) => c.modes[k]).map((k) => [`${NODE}_${FILES[k]}`, sz[FILES[k]], CHANNELS[k]]));
    $('#tree').innerHTML =
      `<li class="dir">${esc(c.rootPath)}/</li><li class="dir l1">${esc(c.envName)}/</li><li class="dir l2">${NODE}/</li>` +
      files.map(([n, s, d]) => `<li class="file l3"><span class="fn">${n}</span><span class="fs">${fmtSize(s)}</span><span class="fd">${d}</span></li>`).join('') +
      `<li class="file l2"><span class="fn">_run_${stamp}.txt</span><span class="fs"></span><span class="fd">run report: machine, time, problem codes</span></li>`;
    $('#treeNote').textContent = (c.count === 'group'
      ? 'Group (9) writes the same files for pos1 to pos9 and nine manifest rows; the simulator has pos5, the center. '
      : '') + (c.stereo === 'Mono' ? 'Mono files hold one panorama instead of two eyes. ' : '') +
      'Sizes are those of the real files of this point.';

    const row = manifestRow(c.weather);
    const NOTES = {
      Filename: 'shared by all files of this position', PosX: 'meters', PosY: 'meters', PosZ: 'meters',
      Qw: 'unit quaternion (Qw \u2265 0)', ExposureEV: 'meter reading; images use a fixed exposure',
      DepthConvention: 'first surface the camera meets', TranslucentElements: 'materials made opaque for the depth pass',
      TranslucentPct: '% of pixels whose first surface is translucent',
    };
    const keys = ['Filename', 'PosX', 'PosY', 'PosZ', 'Qw', 'Qx', 'Qy', 'Qz', 'ExposureEV', 'DepthConvention', 'TranslucentElements', 'TranslucentPct'];
    $('#manifest').innerHTML = '<thead><tr><th>Column</th><th>Value</th><th></th></tr></thead><tbody>' +
      keys.map((k) => `<tr><td>${k}</td><td>${esc(row[k])}</td><td>${NOTES[k] || ''}</td></tr>`).join('') + '</tbody>';
    $('#manifestRaw').textContent = DATA.manifests[c.weather];
    $('#outputs').hidden = false;
  }

  // ---------- wiring ----------
  function stage(el, fn) {
    fn();
    const page = el.closest('.tool-page');
    if (page) visited.add(page.dataset.page);
    refresh();
  }

  function bind() {
    $$('#stepper button').forEach((b) => b.addEventListener('click', () => goStep(b.closest('li').dataset.step)));
    $$('.tool-tab').forEach((t) => t.addEventListener('click', () => showPage(t.dataset.page)));

    $('#preset').addEventListener('focus', () => { presetDone = true; updateSteps(); });
    $('#preset').addEventListener('change', (e) => {
      presetDone = true;
      if (e.target.value === 'Outdoor (v2)') {
        staged.stereo = 'Stereo';
        syncFields();
        refresh();
      }
    });

    $('#envName').addEventListener('input', (e) => stage(e.target, () => { staged.envName = e.target.value; }));
    $('#startIndex').addEventListener('input', (e) => stage(e.target, () => { staged.startIndex = Math.max(1, parseInt(e.target.value, 10) || 1); }));
    $('#rootPath').addEventListener('input', (e) => stage(e.target, () => { staged.rootPath = e.target.value; }));
    $('#tod').addEventListener('change', (e) => stage(e.target, () => { staged.tod = e.target.value; }));
    $('#weather').addEventListener('change', (e) => stage(e.target, () => { staged.weather = e.target.value; }));
    $('#stereo').addEventListener('change', (e) => stage(e.target, () => { staged.stereo = e.target.value; }));
    $('#count').addEventListener('change', (e) => stage(e.target, () => { staged.count = e.target.value; }));
    $$('[data-mode]').forEach((c) => c.addEventListener('change', () => stage(c, () => {
      staged.modes[c.dataset.mode] = c.checked;
    })));

    const setTarget = (v) => { target = v; syncFields(); refresh(); };
    $('#ctTarget').addEventListener('change', (e) => setTarget(e.target.checked));
    $('#plTarget').addEventListener('change', (e) => setTarget(e.target.checked));
    $('#btnTargetAll').addEventListener('click', () => { setTarget(true); toast('Capture Target ticked on every point.'); });
    $('#btnSkipAll').addEventListener('click', () => { setTarget(false); toast('Capture Target cleared on every point. A run would capture nothing (S007).', 'warn'); });
    $('#btnPointList').addEventListener('click', (e) => {
      const pl = $('#pointList'); pl.hidden = !pl.hidden;
      e.target.textContent = pl.hidden ? 'Point List...' : 'Close Point List';
    });
    $$('[data-editor-only]').forEach((b) => b.addEventListener('click', () => toast(EDITOR_ONLY[b.dataset.editorOnly])));

    $('#btnBrowse').addEventListener('click', () => toast('In the editor this opens a folder picker. Type a path in Folder to try it here.'));
    $('#btnLevelSky').addEventListener('click', () => openDialog('Level Sky & Lights',
      '<p>The capture hides the level\u2019s own sun, sky light, sky and fog, and lights the scene with the plugin\u2019s lighting standard instead, so different worlds are shot under the same light.</p>' +
      '<p>This window lists those actors. The choice is kept in Project Settings, not in the level.</p>'));
    $('#btnDetails').addEventListener('click', (e) => {
      const d = $('#details'); d.hidden = !d.hidden;
      e.target.textContent = d.hidden ? '+ Details' : '\u2212 Details';
      e.target.setAttribute('aria-expanded', String(!d.hidden));
    });
    $('#btnCalib').addEventListener('click', (e) => {
      const n = $('#calibNote'); n.hidden = !n.hidden;
      e.target.textContent = n.hidden ? '+ Calibration (for a new outdoor level)' : '\u2212 Calibration (for a new outdoor level)';
      e.target.setAttribute('aria-expanded', String(!n.hidden));
    });
    $$('.help').forEach((b) => b.addEventListener('click', () => {
      const [title, lines] = HELP[b.dataset.help];
      openDialog(title, lines.map((l) => `<p>${esc(l)}</p>`).join(''));
    }));

    $('#btnSemantic').addEventListener('click', () => openDialog('Semantic Labels',
      '<img class="dlg-img" src="assets/simulator/editor/semantic_labels.png" alt="The Semantic Labels window: Open Outliner, a category list with Add to Group, groups such as Ground and Fence with their ID and actors, each with Find and Remove, and Remove Checked, Clear All and Category Editor at the bottom" onerror="this.style.display=\'none\'">' +
      '<ol><li>Select actors in the level, or from the list that <b>Open Outliner</b> shows.</li>' +
      '<li>Choose a category in the drop-down list and press <b>Add to Group</b>. Each category is listed with its color, ID and actors.</li>' +
      '<li><b>Find</b> selects an actor in the level and <b>Remove</b> takes it out of its group. <b>Remove Checked</b> and <b>Clear All</b> remove assignments in bulk.</li>' +
      '<li><b>Category Editor...</b> edits the category table.</li></ol>' +
      '<p>Tick <b>Semantic</b> under Format on the Capture page to record the semantic pass.</p>' +
      '<p class="dlg-note">The point in this simulator (000742) is already labeled.</p>'));
    $('#btnExr').addEventListener('click', () => {
      if (!captured) { toast('Nothing captured yet. Press Play first.'); return; }
      vpMode = 'output'; updateViewport(true);
      toast('The output is open in the viewport. In the editor the EXR Viewer opens the files of a capture.');
    });

    $('#btnApply').addEventListener('click', () => {
      const weatherChanged = staged.weather !== applied.weather;
      applied = clone(staged);
      verifiedKey = null;
      verifyState = null;
      if (vpMode === 'scene') updateViewport(weatherChanged);
      refresh();
      toast(weatherChanged ? `Applied. The level is now ${condLabel(applied)}.` : 'Settings applied.');
    });

    let verifyTimer = null;
    $('#btnVerify').addEventListener('click', () => {
      if (verifyTimer) { clearTimeout(verifyTimer); verifyTimer = null; }
      const problems = runChecks();
      if (!problems.length) {
        verifiedKey = keyOf();
        verifyState = 'ok';
        refresh();
        verifyTimer = setTimeout(() => { verifyState = null; refresh(); }, 2000);
        return;
      }
      verifiedKey = null;
      verifyState = 'err';
      refresh();
      openDialog('Setup & Verify: Issues', '<p>Fix these before capturing:</p><ul class="problems">' +
        problems.map(([code, sev, title, what]) => `<li><span class="code">${code}</span><span class="sev">${sev}</span><b>${esc(title)}</b><p>${esc(what)}</p></li>`).join('') + '</ul>');
    });

    $('#btnPlay').addEventListener('click', play);
    $('#btnStop').addEventListener('click', stop);
    $('#btnReset').addEventListener('click', reset);

    $$('[data-vp]').forEach((b) => b.addEventListener('click', () => { if (!b.disabled) { vpMode = b.dataset.vp; updateViewport(true); } }));
    $$('[data-chan]').forEach((b) => b.addEventListener('click', () => { channel = b.dataset.chan; updateViewport(true); }));
    $$('[data-view]').forEach((b) => b.addEventListener('click', () => { if (!b.disabled) { view = b.dataset.view; updateViewport(false); } }));

    $('#pano').addEventListener('pointermove', onPointer);
    $('#pano').addEventListener('pointerleave', () => { if (vpMode === 'output') $('#readout').textContent = ''; });
    $('#dlgClose').addEventListener('click', closeDialog);
    $('#dialog').addEventListener('click', (e) => { if (e.target.id === 'dialog') closeDialog(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#dialog').hidden) closeDialog(); });
  }

  function reset() {
    if (capTimer) clearTimeout(capTimer);
    staged = clone(DEFAULTS); applied = clone(DEFAULTS);
    target = true; verifiedKey = null; captured = null; capturing = false;
    visited = new Set(); presetDone = false; verifyState = null;
    vpMode = 'scene'; channel = 'color'; view = 'sphere';
    $('#capOverlay').hidden = true;
    $('#outputs').hidden = true;
    closeDialog();
    syncFields();
    showPage('env');
    visited = new Set(); // the Environment page is open at start, but the step counts once the user uses it
    refresh();
    if (viewer) { viewer.resetView(); viewer.autoRotate = true; updateViewport(false); }
  }

  async function init() {
    reset();
    bind();
    try {
      viewer = new window.PanoViewer($('#pano'));
      await loadAll();
      $('#loading').hidden = true;
      updateViewport(false);
    } catch (err) {
      $('#loading').textContent = 'The viewer could not start: ' + err.message;
    }
  }

  init();
})();
