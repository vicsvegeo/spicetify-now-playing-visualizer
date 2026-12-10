// NAME: Now Playing Visualizer
// AUTHOR: blappsdev
// VERSION: 1.1.0
// DESCRIPTION: Turns the cover art in Spotify's Now Playing view into an audio visualizer.
// Driven by Spotify's audio analysis (loudness, pitch, beats and sections, synced to playback).
// Shows in three places:
//  - "panel": over the cover in the Now Playing side panel
//  - "tall":  over the Canvas video in the side panel (toggle with the pill button)
//  - "stage": the expanded / full screen Now Playing view (toggle in its mode switcher)
// https://github.com/blappsdev/spicetify-now-playing-visualizer

(function npvVisualizer() {
  // Installed both by setup and from the Marketplace? Only run once.
  if (window.__nowPlayingVisualizer && window.__nowPlayingVisualizer !== npvVisualizer) return;
  window.__nowPlayingVisualizer = npvVisualizer;
  const S = window.Spicetify;
  if (!S?.Player?.addEventListener || !S?.getAudioData || !document.body) {
    setTimeout(npvVisualizer, 300);
    return;
  }

  const LEVELS = 64;
  const FALLBACK_COLORS = ["#1ed760", "#b3ffcf"];

  // ---- persisted toggles ----
  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem("npvVisualizer:" + k);
        return v == null ? d : v;
      } catch {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem("npvVisualizer:" + k, v);
      } catch {}
    },
  };
  let panelMode = store.get("panelMode", "visualizer"); // "visualizer" | "canvas"
  let stageOn = store.get("stageOn", "1") === "1";

  // ---- per-track data ----
  const analysisCache = new Map();
  let track = { uri: null, analysis: null, colors: FALLBACK_COLORS, maxDb: -5, cover: null, name: "", artist: "" };

  const hasData = (a) => a?.segments?.length > 0;

  function loadAnalysis(uri, item) {
    if (!analysisCache.has(uri)) {
      analysisCache.set(
        uri,
        S.getAudioData(uri)
          .catch(() => null)
          .then((a) => (hasData(a) ? a : findAlternate(uri, item)))
          .catch((e) => {
            console.warn("[npvVisualizer] no audio analysis for", uri, e);
            return null;
          })
      );
    }
    return analysisCache.get(uri);
  }

  // The same recording is often released several times (album, deluxe, regional...) and
  // Spotify only has analysis for some copies. Find another copy with the same title, artist
  // and length (within 3s, which rules out live versions and remixes) and borrow its analysis.
  async function findAlternate(uri, item) {
    const name = item?.name;
    const artist = item?.artists?.[0]?.name || item?.metadata?.artist_name;
    const durMs = Number(item?.duration?.milliseconds ?? item?.metadata?.duration) || 0;
    if (!name || !artist || !S.GraphQL?.Definitions?.searchModalResults) return null;

    const remembered = store.get("alt:" + uri, null);
    if (remembered) {
      const a = await S.getAudioData(remembered).catch(() => null);
      if (hasData(a)) return a;
    }

    const norm = (s) => s.toLowerCase().replace(/\s+-\s+(\d{4}\s+)?remaster(ed)?.*$/, "").trim();
    const res = await S.GraphQL.Request(S.GraphQL.Definitions.searchModalResults, {
      limit: 20,
      numberOfTopResults: 20,
      offset: 0,
      searchTerm: `${name} ${artist}`,
      includeAuthors: false,
    });
    const candidates = (res?.data?.searchV2?.topResultsV2?.itemsV2 || [])
      .map((x) => x.item?.data)
      .filter(
        (t) =>
          t?.uri?.startsWith("spotify:track:") &&
          t.uri !== uri &&
          norm(t.name || "") === norm(name) &&
          (t.artists?.items || []).some((a) => a.profile?.name?.toLowerCase() === artist.toLowerCase())
      )
      .slice(0, 6);

    for (const t of candidates) {
      const a = await S.getAudioData(t.uri).catch(() => null);
      if (hasData(a) && (!durMs || Math.abs(a.track.duration * 1000 - durMs) < 3000)) {
        store.set("alt:" + uri, t.uri);
        return a;
      }
    }
    return null;
  }

  function onSongChange() {
    const item = S.Player.data?.item;
    const uri = item?.uri;
    if (!uri || uri === track.uri) return;
    const t = {
      uri,
      analysis: null,
      colors: FALLBACK_COLORS,
      maxDb: -5,
      cover: null,
      name: item.name || item.metadata?.title || "",
      artist: (item.artists || []).map((a) => a.name).join(", ") || item.metadata?.artist_name || "",
    };
    track = t;
    for (const inst of instances.values()) inst.bg = null;

    if (uri.startsWith("spotify:track:")) {
      loadAnalysis(uri, item).then((a) => {
        if (track !== t || !a?.segments?.length) return;
        t.maxDb = Math.max(...a.segments.map((s) => s.loudness_max));
        t.analysis = a;
      });
    }

    const img = item.metadata?.image_xlarge_url || item.metadata?.image_large_url || item.metadata?.image_url;
    const src = img?.startsWith("spotify:image:") ? `https://i.scdn.co/image/${img.split(":")[2]}` : img;
    if (src) {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => {
        if (track !== t) return;
        t.cover = im;
        t.colors = extractColors(im);
        for (const inst of instances.values()) inst.bg = null;
      };
      im.src = src;
    }
  }

  // Picks the most vivid color in the cover plus a lighter tint of it
  // (Spicetify.colorExtractor returns null on this Spotify build).
  function extractColors(im) {
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 32;
      const g = c.getContext("2d");
      g.drawImage(im, 0, 0, 32, 32);
      const d = g.getImageData(0, 0, 32, 32).data;
      let best = null, bestScore = -1;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], gr = d[i + 1], b = d[i + 2];
        const max = Math.max(r, gr, b), min = Math.min(r, gr, b);
        const sat = max ? (max - min) / max : 0;
        const score = sat * 0.7 + (max / 255) * 0.3 - (max < 60 ? 1 : 0);
        if (score > bestScore) (bestScore = score), (best = [r, gr, b]);
      }
      if (!best || bestScore < 0.25) return FALLBACK_COLORS;
      // Boost to full brightness so bars stay visible on the dark background.
      const k = 255 / Math.max(...best);
      const main = best.map((v) => Math.round(v * k));
      const light = main.map((v) => Math.round(v + (255 - v) * 0.6));
      const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
      return [hex(main), hex(light)];
    } catch {
      return FALLBACK_COLORS;
    }
  }

  // ---- analysis lookups ----
  function findIndex(arr, t) {
    let lo = 0, hi = (arr?.length || 0) - 1;
    if (hi < 0 || t < arr[0].start) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (arr[mid].start <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  const lerp = (a, b, k) => a + (b - a) * Math.min(1, Math.max(0, k));

  function sample(a, maxDb, t) {
    const i = findIndex(a.segments, t);
    if (i < 0) return null;
    const seg = a.segments[i];
    const next = a.segments[i + 1];
    const local = t - seg.start;
    const db =
      local < seg.loudness_max_time
        ? lerp(seg.loudness_start, seg.loudness_max, local / (seg.loudness_max_time || 1e-3))
        : lerp(seg.loudness_max, next ? next.loudness_start : -60, (local - seg.loudness_max_time) / (seg.duration - seg.loudness_max_time || 1e-3));
    const amp = Math.pow(Math.min(1, Math.max(0, (db - (maxDb - 30)) / 30)), 1.4);

    // Cross-fade pitch vectors into the next segment so bars glide instead of jumping.
    const k = Math.max(0, (local - seg.duration * 0.6) / (seg.duration * 0.4));
    const pitches = seg.pitches.map((p, j) => lerp(p, next ? next.pitches[j] : p, k));

    const b = findIndex(a.beats, t);
    const beat = b >= 0 ? Math.exp(-(t - a.beats[b].start) / 0.11) * Math.max(0.4, a.beats[b].confidence) : 0;
    return { amp, pitches, timbre: seg.timbre, beat, beatIndex: b, beatConf: b >= 0 ? a.beats[b].confidence : 0, sectionIndex: findIndex(a.sections, t) };
  }

  // ---- shared audio state, updated once per frame ----
  const audio = {
    levels: new Float32Array(LEVELS),
    amp: 0,
    beat: 0,
    angle: 0,
    spinDir: 1,
    flash: 0,
    onset: 0, // >0 on the frame a new beat starts (its strength)
    lastBeat: -1,
    lastSection: -1,
    playing: false,
  };

  function updateAudio(now, dt) {
    const playing = !S.Player.data?.isPaused;
    const t = (S.Player.getProgress?.() ?? 0) / 1000;
    const s = playing && track.analysis ? sample(track.analysis, track.maxDb, t) : null;
    audio.playing = playing;

    const targetAmp = s ? s.amp : 0;
    audio.amp += (targetAmp - audio.amp) * (targetAmp > audio.amp ? 0.45 : 0.1);
    audio.beat = Math.max(s ? s.beat : 0, audio.beat * Math.pow(0.02, dt));
    if (playing) audio.angle += dt * 0.25 * audio.spinDir;

    audio.onset = 0;
    if (s && s.beatIndex !== audio.lastBeat) {
      if (s.beatIndex === audio.lastBeat + 1) audio.onset = Math.max(0.35, s.beatConf) * (0.5 + s.amp);
      audio.lastBeat = s.beatIndex;
    }
    if (s && s.sectionIndex !== audio.lastSection) {
      if (audio.lastSection >= 0 && s.sectionIndex === audio.lastSection + 1) {
        audio.flash = 1;
        audio.spinDir *= -1;
      }
      audio.lastSection = s.sectionIndex;
    }
    audio.flash *= Math.pow(0.15, dt);

    const L = audio.levels;
    for (let i = 0; i < LEVELS; i++) {
      let target = 0;
      if (s) {
        const p = (i / (LEVELS - 1)) * 11;
        const lo = Math.floor(p), hi = Math.min(11, lo + 1);
        const pitch = lerp(s.pitches[lo], s.pitches[hi], p - lo);
        const tim = Math.abs(s.timbre[1 + (i % 11)] || 0) / 150;
        const wobble = 0.08 * Math.sin(now / 180 + i * 0.9);
        target = s.amp * (0.25 + 0.6 * pitch + 0.25 * tim + wobble) * (1 + 0.25 * audio.beat);
      } else if (playing) {
        target = 0.06 + 0.04 * Math.sin(now / 400 + i * 0.5); // gentle idle while analysis loads
      }
      L[i] += (target - L[i]) * (target > L[i] ? 0.5 : 0.12);
    }
  }

  const level = (x) => {
    // x in [0,1] -> interpolated level
    const p = Math.min(1, Math.max(0, x)) * (LEVELS - 1);
    const i = Math.floor(p);
    return lerp(audio.levels[i], audio.levels[Math.min(LEVELS - 1, i + 1)], p - i);
  };

  // ---- colors ----
  // "#rrggbb" -> [r, g, b] in 0..1
  function rgb(color) {
    const m = /^#?([0-9a-f]{6})$/i.exec(color || "");
    const n = m ? parseInt(m[1], 16) : 0x1ed760;
    return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const mixRgb = (a, b, k) => [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];

  // ---- 2D-built textures (rebuilt only when the track or size changes) ----
  function buildBackground(inst, W, H) {
    const off = document.createElement("canvas");
    off.width = W;
    off.height = H;
    const o = off.getContext("2d");
    o.fillStyle = "#121212";
    o.fillRect(0, 0, W, H);
    if (track.cover) {
      const blur = Math.round(Math.max(W, H) / 14);
      o.filter = `blur(${blur}px) brightness(0.4) saturate(1.4)`;
      const side = Math.max(W, H) * 1.3; // cover-fit plus bleed for the blur edges
      o.drawImage(track.cover, (W - side) / 2, (H - side) / 2, side, side);
      o.filter = "none";
    }
    if (inst.mode !== "panel") {
      const v = o.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.3, W / 2, H / 2, Math.max(W, H) * 0.75);
      v.addColorStop(0, "rgba(0,0,0,0)");
      v.addColorStop(1, "rgba(0,0,0,0.65)");
      o.fillStyle = v;
      o.fillRect(0, 0, W, H);
    }
    inst.bg = off;
  }

  // Track title and artist for the stage view, with their blurred shadow.
  let titleCache = null;
  function titleImage(W, H) {
    if (!track.name) return null;
    const key = `${track.name}|${track.artist}|${W}|${H}`;
    if (titleCache?.key !== key) {
      const fam = getComputedStyle(document.body).fontFamily || "sans-serif";
      const size = Math.round(Math.min(W, H) * 0.05);
      const pad = Math.ceil(size * 1.2);
      const x = W * 0.035, y = H - H * 0.07;
      const top = Math.max(0, Math.floor(y - size * 1.75 - pad));
      const c = document.createElement("canvas");
      c.width = Math.min(W, Math.ceil(W * 0.6 + x + pad));
      c.height = H - top;
      const o = c.getContext("2d");
      o.shadowColor = "rgba(0,0,0,0.7)";
      o.shadowBlur = size * 0.4;
      o.fillStyle = "#fff";
      o.font = `700 ${size}px ${fam}`;
      o.fillText(track.name, x, y - size * 0.75 - top, W * 0.6);
      o.fillStyle = "rgba(255,255,255,0.7)";
      o.font = `500 ${Math.round(size * 0.55)}px ${fam}`;
      o.fillText(track.artist, x, y - top, W * 0.6);
      titleCache = { key, canvas: c, top };
    }
    return titleCache;
  }

  // ---- WebGL renderer ----
  // Everything is drawn on the GPU: the shapes (bars, stars, particles, rings) as instanced quads
  // shaded by a signed-distance function, and the glow, blob outline and cover disc as one quad each.
  // A frame is about ten draw calls regardless of how many particles or stars are on screen.
  const VS_QUAD = `#version 300 es
    in vec2 a_corner;
    uniform vec2 u_res;
    uniform vec4 u_rect;
    out vec2 v_px;
    out vec2 v_uv;
    void main() {
      v_uv = a_corner * 0.5 + 0.5;
      v_px = u_rect.xy + v_uv * u_rect.zw;
      vec2 clip = v_px / u_res * 2.0 - 1.0;
      gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    }`;

  // Instanced shapes. Each instance is a segment p0->p1 with a half width, drawn as a capsule
  // (round ends), a box (square ends) or, when ringR > 0, a circle outline of radius ringR.
  // Color is a gradient from col0 at p0 to col1 at p1 (straight alpha).
  const VS_SHAPE = `#version 300 es
    in vec2 a_corner;
    in vec4 a_seg;   // x0 y0 x1 y1
    in vec4 a_shape; // halfWidth, ringR, round, _
    in vec4 a_col0;
    in vec4 a_col1;
    uniform vec2 u_res;
    out vec2 v_local;
    out float v_len;
    out vec3 v_shape;
    out vec4 v_c0;
    out vec4 v_c1;
    void main() {
      vec2 p0 = a_seg.xy, p1 = a_seg.zw;
      vec2 d = p1 - p0;
      float len = length(d);
      vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
      vec2 nrm = vec2(-dir.y, dir.x);
      float hw = a_shape.x + 1.5;
      float along = mix(-hw, len + hw, a_corner.x * 0.5 + 0.5);
      float across = a_corner.y * hw;
      vec2 pos = p0 + dir * along + nrm * across;
      v_local = vec2(along, across);
      v_len = len;
      v_shape = a_shape.xyz;
      v_c0 = a_col0;
      v_c1 = a_col1;
      vec2 clip = pos / u_res * 2.0 - 1.0;
      gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    }`;
  const FS_SHAPE = `#version 300 es
    precision highp float;
    in vec2 v_local;
    in float v_len;
    in vec3 v_shape;
    in vec4 v_c0;
    in vec4 v_c1;
    out vec4 o;
    void main() {
      float hw = v_shape.x, d;
      if (v_shape.y > 0.0) {
        d = abs(length(v_local) - v_shape.y) - (hw - v_shape.y);
      } else if (v_shape.z > 0.5) {
        float t = clamp(v_local.x, 0.0, v_len);
        d = length(vec2(v_local.x - t, v_local.y)) - hw;
      } else {
        vec2 q = vec2(abs(v_local.x - v_len * 0.5) - v_len * 0.5, abs(v_local.y) - hw);
        d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      }
      float cov = clamp(0.5 - d, 0.0, 1.0);
      vec4 c = mix(v_c0, v_c1, v_len > 0.0 ? clamp(v_local.x / v_len, 0.0, 1.0) : 0.0);
      o = vec4(c.rgb * c.a, c.a) * cov;
    }`;

  const FS_TEX = `#version 300 es
    precision highp float;
    in vec2 v_uv;
    uniform sampler2D u_tex;
    out vec4 o;
    void main() { o = texture(u_tex, v_uv); }`;

  // Radial gradient: color (straight alpha) at radius <= r0 fading to transparent at r1.
  const FS_GLOW = `#version 300 es
    precision highp float;
    in vec2 v_px;
    uniform vec2 u_c;
    uniform vec2 u_r;
    uniform vec4 u_col;
    out vec4 o;
    void main() {
      float k = 1.0 - clamp((length(v_px - u_c) - u_r.x) / (u_r.y - u_r.x), 0.0, 1.0);
      o = vec4(u_col.rgb, 1.0) * u_col.a * k;
    }`;

  // Closed outline whose radius follows the levels; u_r holds BLOB_N + 1 radii around the circle.
  const BLOB_N = 96;
  const FS_BLOB = `#version 300 es
    precision highp float;
    in vec2 v_px;
    uniform vec2 u_c;
    uniform float u_start;
    uniform float u_r[${BLOB_N + 1}];
    uniform float u_width;
    uniform vec4 u_col;
    out vec4 o;
    void main() {
      vec2 p = v_px - u_c;
      float f = fract((atan(p.y, p.x) - u_start) / 6.2831853) * ${BLOB_N}.0;
      int i = int(floor(f));
      float r = mix(u_r[i], u_r[min(i + 1, ${BLOB_N})], f - float(i));
      float d = abs(length(p) - r) - u_width * 0.5;
      o = vec4(u_col.rgb, 1.0) * u_col.a * clamp(0.5 - d, 0.0, 1.0);
    }`;

  // The spinning cover: soft shadow, dark disc with the rotated cover clipped into it, spindle hole.
  const FS_DISC = `#version 300 es
    precision highp float;
    in vec2 v_px;
    uniform vec2 u_c;
    uniform float u_inner;
    uniform float u_angle;
    uniform float u_hasCover;
    uniform sampler2D u_tex;
    out vec4 o;
    void main() {
      vec2 p = v_px - u_c;
      float d = length(p);
      vec4 col = vec4(0.0, 0.0, 0.0, 0.55 * (1.0 - clamp((d - 0.9 * u_inner) / (0.32 * u_inner), 0.0, 1.0)));
      vec4 disc = vec4(0.094, 0.094, 0.094, 1.0);
      if (u_hasCover > 0.5) {
        float cs = cos(u_angle), sn = sin(u_angle);
        vec2 q = vec2(cs * p.x + sn * p.y, -sn * p.x + cs * p.y);
        vec4 t = texture(u_tex, q / (2.0 * u_inner) + 0.5);
        disc = t + (1.0 - t.a) * disc;
      }
      float inDisc = clamp(u_inner - d + 0.5, 0.0, 1.0);
      col = disc * inDisc + col * (1.0 - inDisc);
      float inHole = clamp(u_inner * 0.08 - d + 0.5, 0.0, 1.0);
      o = vec4(0.071, 0.071, 0.071, 1.0) * inHole + col * (1.0 - inHole);
    }`;

  const FLOATS_PER_SHAPE = 16;

  function createGL(canvas) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: "low-power" });
    if (!gl) return null;

    const compile = (vs, fs) => {
      const p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
        gl.attachShader(p, sh);
      }
      gl.bindAttribLocation(p, 0, "a_corner");
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, "");
        u[name] = gl.getUniformLocation(p, name);
      }
      return { p, u };
    };

    const corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    // Plain quad VAO for the full-quad programs.
    const quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Instanced VAO for shapes.
    const shape = compile(VS_SHAPE, FS_SHAPE);
    const shapeVao = gl.createVertexArray();
    gl.bindVertexArray(shapeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const instBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    ["a_seg", "a_shape", "a_col0", "a_col1"].forEach((name, k) => {
      const loc = gl.getAttribLocation(shape.p, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, FLOATS_PER_SHAPE * 4, k * 16);
      gl.vertexAttribDivisor(loc, 1);
    });
    gl.bindVertexArray(null);

    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.enable(gl.BLEND);

    return {
      gl,
      quadVao,
      shapeVao,
      instBuf,
      shape,
      tex: compile(VS_QUAD, FS_TEX),
      glow: compile(VS_QUAD, FS_GLOW),
      blob: compile(VS_QUAD, FS_BLOB),
      disc: compile(VS_QUAD, FS_DISC),
      data: new Float32Array(FLOATS_PER_SHAPE * 1024),
      count: 0,
      blobR: new Float32Array(BLOB_N + 1),
      textures: new Map(), // slot -> { tex, src }
      W: 0,
      H: 0,
    };
  }

  // Uploads `src` into the texture for `slot` if it changed since last time.
  function texFor(R, slot, src, mips) {
    const { gl } = R;
    let t = R.textures.get(slot);
    if (!t) R.textures.set(slot, (t = { tex: gl.createTexture(), src: null }));
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    if (t.src !== src) {
      t.src = src;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (mips) gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    }
    return t.tex;
  }

  function useQuad(R, prog, x, y, w, h) {
    const { gl } = R;
    gl.useProgram(prog.p);
    gl.bindVertexArray(R.quadVao);
    gl.uniform2f(prog.u.u_res, R.W, R.H);
    gl.uniform4f(prog.u.u_rect, x, y, w, h);
  }
  const drawQuad = (R) => R.gl.drawArrays(R.gl.TRIANGLE_STRIP, 0, 4);

  // Queue one shape; rgb arrays in 0..1, alphas straight.
  function pushShape(R, x0, y0, x1, y1, hw, ringR, round, c0, a0, c1, a1) {
    if (R.count * FLOATS_PER_SHAPE >= R.data.length) {
      const bigger = new Float32Array(R.data.length * 2);
      bigger.set(R.data);
      R.data = bigger;
    }
    const d = R.data, i = R.count++ * FLOATS_PER_SHAPE;
    d[i] = x0; d[i + 1] = y0; d[i + 2] = x1; d[i + 3] = y1;
    d[i + 4] = hw; d[i + 5] = ringR; d[i + 6] = round ? 1 : 0; d[i + 7] = 0;
    d[i + 8] = c0[0]; d[i + 9] = c0[1]; d[i + 10] = c0[2]; d[i + 11] = a0;
    d[i + 12] = c1[0]; d[i + 13] = c1[1]; d[i + 14] = c1[2]; d[i + 15] = a1;
  }

  // Draw the queued shapes; additive for the particles' "lighter" glow.
  function flushShapes(R, additive) {
    if (!R.count) return;
    const { gl } = R;
    gl.blendFunc(gl.ONE, additive ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(R.shape.p);
    gl.uniform2f(R.shape.u.u_res, R.W, R.H);
    gl.bindVertexArray(R.shapeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, R.instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, R.data.subarray(0, R.count * FLOATS_PER_SHAPE), gl.STREAM_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, R.count);
    R.count = 0;
    if (additive) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  // ---- scene pieces ----
  function drawBackground(R, inst, W, H) {
    if (!inst.bg || inst.bg.width !== W || inst.bg.height !== H) buildBackground(inst, W, H);
    const zoom = 1 + 0.03 * audio.beat;
    R.gl.activeTexture(R.gl.TEXTURE0);
    texFor(R, "bg", inst.bg, false);
    useQuad(R, R.tex, (W - W * zoom) / 2, (H - H * zoom) / 2, W * zoom, H * zoom);
    drawQuad(R);
  }

  function drawGlow(R, cx, cy, inner, reach, c1) {
    const r1 = inner + reach * (0.6 + audio.amp);
    useQuad(R, R.glow, cx - r1, cy - r1, r1 * 2, r1 * 2);
    const c = rgb(c1);
    R.gl.uniform2f(R.glow.u.u_c, cx, cy);
    R.gl.uniform2f(R.glow.u.u_r, inner * 0.8, r1);
    R.gl.uniform4f(R.glow.u.u_col, c[0], c[1], c[2], 0.35 + 0.35 * audio.beat);
    drawQuad(R);
  }

  function drawRing(R, cx, cy, inner, maxLen, bars, c1, c2, widthScale = 0.55) {
    const total = bars * 2;
    const hw = Math.max(1.5, ((2 * Math.PI * inner) / total) * widthScale) / 2;
    const a = rgb(c1), b = rgb(c2);
    const base = inner + Math.max(3, inner * 0.04);
    // Matches the old radial gradient: c1 at the disc edge to c2 at full length.
    const colorAt = (r) => mixRgb(a, b, (r - inner) / maxLen);
    const cBase = colorAt(base);
    for (let j = 0; j < total; j++) {
      const x = (j < bars ? j : total - 1 - j) / (bars - 1);
      const len = 2 + level(x) * maxLen;
      const ang = -Math.PI / 2 + (j / total) * Math.PI * 2 + audio.angle * 0.2;
      const cos = Math.cos(ang), sin = Math.sin(ang);
      pushShape(R, cx + cos * base, cy + sin * base, cx + cos * (base + len), cy + sin * (base + len), hw, 0, true, cBase, 1, colorAt(base + len), 1);
    }
    flushShapes(R, false);
  }

  function drawBlob(R, cx, cy, radius, amp, c2) {
    for (let j = 0; j <= BLOB_N; j++) {
      const x = (j <= BLOB_N / 2 ? j : BLOB_N - j) / (BLOB_N / 2);
      R.blobR[j] = radius + level(x) * amp;
    }
    let maxR = 0;
    for (const r of R.blobR) maxR = Math.max(maxR, r);
    const lw = Math.max(1.5, radius * 0.012);
    const ext = maxR + lw + 2;
    useQuad(R, R.blob, cx - ext, cy - ext, ext * 2, ext * 2);
    const c = rgb(c2);
    R.gl.uniform2f(R.blob.u.u_c, cx, cy);
    R.gl.uniform1f(R.blob.u.u_start, -Math.PI / 2 - audio.angle * 0.35);
    R.gl.uniform1fv(R.blob.u.u_r, R.blobR);
    R.gl.uniform1f(R.blob.u.u_width, lw);
    R.gl.uniform4f(R.blob.u.u_col, c[0], c[1], c[2], 0.35 + 0.4 * audio.beat);
    drawQuad(R);
  }

  function drawDisc(R, cx, cy, inner) {
    const ext = inner * 1.25 + 2;
    useQuad(R, R.disc, cx - ext, cy - ext, ext * 2, ext * 2);
    R.gl.activeTexture(R.gl.TEXTURE0);
    if (track.cover) texFor(R, "cover", track.cover, true);
    R.gl.uniform2f(R.disc.u.u_c, cx, cy);
    R.gl.uniform1f(R.disc.u.u_inner, inner);
    R.gl.uniform1f(R.disc.u.u_angle, audio.angle);
    R.gl.uniform1f(R.disc.u.u_hasCover, track.cover ? 1 : 0);
    drawQuad(R);
  }

  function updateDrawShocks(R, inst, cx, cy, inner, scale, dt, c2) {
    if (audio.onset) inst.shocks.push({ r: inner, a: Math.min(0.8, 0.3 + audio.onset * 0.4) });
    const hw = Math.max(1, scale * 0.006) / 2;
    const c = rgb(c2);
    for (let i = inst.shocks.length - 1; i >= 0; i--) {
      const s = inst.shocks[i];
      s.r += dt * scale * 0.55;
      s.a *= Math.pow(0.12, dt);
      if (s.a < 0.02) {
        inst.shocks.splice(i, 1);
        continue;
      }
      pushShape(R, cx, cy, cx, cy, s.r + hw, s.r, false, c, s.a, c, s.a);
    }
    flushShapes(R, false);
  }

  function updateDrawParticles(R, inst, cx, cy, inner, scale, dt, colors) {
    const P = inst.particles;
    const spawn = (n, speed) => {
      for (let k = 0; k < n && P.length < 500; k++) {
        const a = Math.random() * Math.PI * 2;
        const v = speed * (0.4 + Math.random() * 0.8);
        P.push({
          x: cx + Math.cos(a) * inner * 1.1,
          y: cy + Math.sin(a) * inner * 1.1,
          vx: Math.cos(a) * v,
          vy: Math.sin(a) * v,
          life: 1,
          decay: 0.5 + Math.random() * 0.7,
          size: scale * (0.002 + Math.random() * 0.005),
          color: Math.random() < 0.6 ? 0 : 1,
        });
      }
    };
    if (audio.onset) spawn(Math.round(12 + audio.onset * 40), scale * 0.6);
    if (audio.playing && Math.random() < audio.amp * 0.8) spawn(1, scale * 0.25);

    const cols = colors.map(rgb);
    const drag = Math.pow(0.35, dt);
    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= drag;
      p.vy *= drag;
      p.life -= dt * p.decay;
      if (p.life <= 0) {
        P.splice(i, 1);
        continue;
      }
      const c = cols[p.color], a = p.life * 0.9;
      pushShape(R, p.x, p.y, p.x, p.y, p.size * (0.6 + p.life), 0, true, c, a, c, a);
    }
    flushShapes(R, true);
  }

  // Warp-speed starfield; speed follows loudness and kicks on beats.
  const WHITE = [1, 1, 1];
  function updateDrawStars(R, inst, cx, cy, W, H, dt) {
    if (!inst.stars) {
      inst.stars = Array.from({ length: 160 }, () => ({ x: Math.random() * 2 - 1, y: Math.random() * 2 - 1, z: Math.random() }));
    }
    const speed = (audio.playing ? 0.04 : 0.005) + audio.amp * 0.45 + audio.beat * 0.6;
    const f = Math.max(W, H) * 0.5;
    for (const s of inst.stars) {
      const z0 = s.z;
      s.z -= dt * speed;
      if (s.z <= 0.02) {
        s.x = Math.random() * 2 - 1;
        s.y = Math.random() * 2 - 1;
        s.z = 1;
        continue;
      }
      const x0 = cx + (s.x / z0) * f * 0.3, y0 = cy + (s.y / z0) * f * 0.3;
      const x1 = cx + (s.x / s.z) * f * 0.3, y1 = cy + (s.y / s.z) * f * 0.3;
      if (x1 < 0 || x1 > W || y1 < 0 || y1 > H) continue;
      const a = Math.min(1, (1 - s.z) * 1.2) * 0.7;
      pushShape(R, x0, y0, x1, y1, Math.max(0.6, (1 - s.z) * f * 0.006) / 2, 0, true, WHITE, a, WHITE, a);
    }
    flushShapes(R, false);
  }

  // Full-width mirrored spectrum along the bottom edge.
  function drawSpectrum(R, W, H, c1, c2) {
    const n = 48; // per side
    const gap = W / (n * 2);
    const maxH = H * 0.2;
    const a = rgb(c1), b = rgb(c2);
    // Vertical gradient: c1 @0.85 at the bottom, c2 @0.5 at 60% of maxH, transparent at maxH.
    const at = (k) => (k <= 0.6 ? [mixRgb(a, b, k / 0.6), lerp(0.85, 0.5, k / 0.6)] : [b, lerp(0.5, 0, (k - 0.6) / 0.4)]);
    const hw = gap * 0.3;
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < n; i++) {
        const h = 2 + level(i / (n - 1)) * maxH * (1 - (i / n) * 0.3);
        const x = W / 2 + side * (i + 0.5) * gap;
        const k = h / maxH;
        const [c0, a0] = at(0);
        if (k > 0.6) {
          // Split at the gradient's middle stop so the two-color lerp matches it.
          const mid = H - maxH * 0.6;
          const [cm, am] = at(0.6);
          const [ct, at_] = at(k);
          pushShape(R, x, H, x, mid, hw, 0, false, c0, a0, cm, am);
          pushShape(R, x, mid, x, H - h, hw, 0, false, cm, am, ct, at_);
        } else {
          const [ct, at_] = at(k);
          pushShape(R, x, H, x, H - h, hw, 0, false, c0, a0, ct, at_);
        }
      }
    }
    flushShapes(R, false);
  }

  function drawTitle(R, W, H) {
    const t = titleImage(W, H);
    if (!t) return;
    R.gl.activeTexture(R.gl.TEXTURE0);
    texFor(R, "title", t.canvas, false);
    useQuad(R, R.tex, 0, t.top, t.canvas.width, t.canvas.height);
    drawQuad(R);
  }

  // ---- per-mode scenes ----
  function drawInstance(inst, now, dt) {
    const { canvas, mode } = inst;
    const R = inst.gl;
    const W = canvas.width, H = canvas.height;
    if (!W || !H || !R || R.gl.isContextLost()) return;
    const { gl } = R;
    R.W = W;
    R.H = H;
    gl.viewport(0, 0, W, H);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const [c1, c2] = track.colors.length > 1 ? track.colors : [track.colors[0], "#ffffff"];
    drawBackground(R, inst, W, H);

    if (mode === "panel") {
      const size = Math.min(W, H);
      const cx = W / 2, cy = H / 2;
      const inner = size * (0.2 + 0.015 * audio.beat);
      const maxLen = size * 0.27;
      drawGlow(R, cx, cy, inner, maxLen, c1);
      updateDrawShocks(R, inst, cx, cy, inner, size, dt, c2);
      drawRing(R, cx, cy, inner, maxLen, 36, c1, c2);
      drawDisc(R, cx, cy, inner);
      return;
    }

    // "tall" fills the side panel behind its text; "stage" is the expanded / full screen view.
    const size = Math.min(W, H);
    const cx = W / 2;
    let cy = H / 2;
    if (mode === "tall") {
      const r = inst.anchor?.()?.getBoundingClientRect();
      const cr = canvas.getBoundingClientRect();
      cy = r && r.height ? ((r.top + r.height / 2 - cr.top) / cr.height) * H : H * 0.3;
    }
    const base = mode === "tall" ? W * 0.9 : size;
    const inner = base * ((mode === "tall" ? 0.2 : 0.16) + 0.012 * audio.beat);
    const maxLen = base * (mode === "tall" ? 0.25 : 0.2);

    updateDrawStars(R, inst, cx, cy, W, H, dt);
    drawGlow(R, cx, cy, inner, maxLen * 1.4, c1);
    updateDrawShocks(R, inst, cx, cy, inner, Math.max(W, H), dt, c2);
    if (mode === "stage") drawSpectrum(R, W, H, c1, c2);
    updateDrawParticles(R, inst, cx, cy, inner, base, dt, [c1, c2]);
    drawBlob(R, cx, cy, inner + maxLen * 0.55, maxLen * 0.9, c2);
    drawRing(R, cx, cy, inner, maxLen, mode === "stage" ? 64 : 48, c1, c2, mode === "stage" ? 0.5 : 0.55);
    drawDisc(R, cx, cy, inner);
    if (mode === "stage") drawTitle(R, W, H);

    if (audio.flash > 0.01) {
      const c = rgb(c2), a = audio.flash * 0.22;
      pushShape(R, 0, H / 2, W, H / 2, H / 2, 0, false, c, a, c, a);
      flushShapes(R, false);
    }
  }

  // ---- instances & loop ----
  const instances = new Map(); // mode -> { mode, canvas, gl, host, bg, shocks, particles, stars, anchor }
  const resizer = new ResizeObserver((entries) => {
    for (const e of entries) {
      const c = e.target;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      c.width = Math.round(c.clientWidth * dpr);
      c.height = Math.round(c.clientHeight * dpr);
    }
  });

  function ensureInstance(mode, host, anchor) {
    let inst = instances.get(mode);
    if (inst && inst.host === host && inst.canvas.isConnected) {
      inst.anchor = anchor;
      return inst;
    }
    if (inst) {
      resizer.unobserve(inst.canvas);
      inst.canvas.remove();
    }
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    const canvas = document.createElement("canvas");
    canvas.className = `npv-visualizer npv-visualizer--${mode}`;
    host.appendChild(canvas);
    let gl = null;
    try {
      gl = createGL(canvas);
    } catch (e) {
      console.warn("[npvVisualizer] WebGL setup failed", e);
    }
    // A lost GPU context (driver reset, sleep) is replaced by remounting the canvas.
    canvas.addEventListener("webglcontextlost", () => setTimeout(() => instances.get(mode)?.canvas === canvas && dropInstance(mode)));
    inst = { mode, canvas, gl, host, bg: null, shocks: [], particles: [], stars: null, anchor, born: performance.now() };
    instances.set(mode, inst);
    resizer.observe(canvas);
    return inst;
  }

  function dropInstance(mode) {
    const inst = instances.get(mode);
    if (!inst) return;
    resizer.unobserve(inst.canvas);
    inst.canvas.remove();
    instances.delete(mode);
  }

  // Spotify's Chromium doesn't always sync rAF to the display (it ran at ~200fps on a 100Hz screen),
  // so skip frames to stay near the target fps (localStorage "npvVisualizer:fps", default 60).
  // Frames are scheduled on a fixed grid so the average rate hits the target.
  const TARGET_FPS = Math.max(15, Math.min(240, +localStorage.getItem("npvVisualizer:fps") || 60));
  const FRAME_MS = 1000 / TARGET_FPS;
  let lastFrame = performance.now();
  let nextFrame = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (now < nextFrame - 1) return;
    nextFrame = now - nextFrame > FRAME_MS ? now + FRAME_MS : nextFrame + FRAME_MS;
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;

    // "songchange" doesn't fire for the track already loaded at startup, so also check here.
    if (S.Player.data?.item?.uri && S.Player.data.item.uri !== track.uri) onSongChange();

    let any = false;
    for (const inst of instances.values()) {
      if (!inst.canvas.isConnected) continue;
      // WebGL can fail to start (e.g. while Spotify's GPU process is still starting up): retry with
      // a fresh canvas instead of leaving an empty one over the cover.
      if (!inst.gl && now - inst.born > 2000) {
        dropInstance(inst.mode);
        continue;
      }
      inst.visible = inst.canvas.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true;
      any ||= inst.visible;
    }
    positionPill();
    if (!any) return;
    updateAudio(now, dt);
    for (const inst of instances.values()) if (inst.visible && inst.canvas.isConnected) drawInstance(inst, now, dt);
  }

  // ---- side panel Canvas-video toggle pill ----
  const pill = document.createElement("button");
  pill.className = "npv-visualizer-pill";
  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    panelMode = panelMode === "visualizer" ? "canvas" : "visualizer";
    store.set("panelMode", panelMode);
    applyPanelMode();
  });
  const ICON_BARS = '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M1 9h2v5H1zM5 5h2v9H5zM9 2h2v12H9zM13 7h2v7h-2z"/></svg>';
  const ICON_VIDEO = '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M11.196 8 6 5v6z"/><path d="M15.002 1.75A1.75 1.75 0 0 0 13.252 0h-10.5a1.75 1.75 0 0 0-1.75 1.75v12.5c0 .966.783 1.75 1.75 1.75h10.5a1.75 1.75 0 0 0 1.75-1.75zm-1.75-.25a.25.25 0 0 1 .25.25v12.5a.25.25 0 0 1-.25.25h-10.5a.25.25 0 0 1-.25-.25V1.75a.25.25 0 0 1 .25-.25z"/></svg>';

  function applyPanelMode() {
    // Only touch the DOM when the mode changed, or the MutationObserver would loop.
    if (pill.dataset.mode !== panelMode) {
      pill.dataset.mode = panelMode;
      pill.innerHTML = panelMode === "visualizer" ? `${ICON_VIDEO}<span>Switch to Canvas</span>` : `${ICON_BARS}<span>Switch to visualizer</span>`;
    }
    const tall = instances.get("tall");
    if (tall) tall.canvas.style.display = panelMode === "visualizer" ? "" : "none";
  }

  function positionPill() {
    const tall = instances.get("tall");
    const anchor = tall?.canvas.isConnected && tall.anchor?.();
    const aside = anchor && anchor.closest("aside");
    if (!anchor || !aside) {
      pill.style.display = "none";
      return;
    }
    const r = anchor.getBoundingClientRect();
    const ar = aside.getBoundingClientRect();
    const y = r.bottom - 44;
    if (!r.height || y < ar.top + 50 || y > ar.bottom - 40) {
      pill.style.display = "none";
      return;
    }
    pill.style.display = "";
    pill.style.top = `${y}px`;
    pill.style.left = `${r.left + r.width / 2}px`;
  }

  // ---- expanded / full screen mode switcher button ----
  let checkedCls = [];
  let switchingToArtwork = false; // our own click on Spotify's artwork button

  function syncStageButton(group) {
    let btn = group.querySelector(".npv-visualizer-radio");
    const native = [...group.querySelectorAll('button[role="radio"]:not(.npv-visualizer-radio)')];
    if (!native.length) return;
    if (!checkedCls.length) {
      const on = native.find((b) => b.getAttribute("aria-checked") === "true");
      const off = native.find((b) => b.getAttribute("aria-checked") !== "true");
      if (on && off) checkedCls = [...on.classList].filter((c) => !off.classList.contains(c));
    }
    if (!btn) {
      btn = native[0].cloneNode(true);
      btn.classList.add("npv-visualizer-radio");
      btn.removeAttribute("disabled");
      btn.setAttribute("value", "visualizer");
      btn.setAttribute("aria-label", "Show visualizer");
      btn.title = "Show visualizer";
      const wrap = btn.querySelector("span") || btn;
      wrap.innerHTML = ICON_BARS;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        stageOn = true;
        store.set("stageOn", "1");
        mountAll();
      });
      group.appendChild(btn);
      group.addEventListener(
        "click",
        (e) => {
          if (switchingToArtwork || e.target.closest(".npv-visualizer-radio")) return;
          if (e.target.closest('button[role="radio"]')) {
            stageOn = false;
            store.set("stageOn", "0");
            mountAll();
          }
        },
        true
      );
    }
    // The visualizer sits on the artwork stage, which lyrics / Canvas / artist modes don't
    // show, so while it's on keep Spotify in artwork mode.
    const art = native.find((b) => b.getAttribute("value") === "artwork");
    if (stageOn && art && art.getAttribute("aria-checked") !== "true") {
      switchingToArtwork = true;
      art.click();
      switchingToArtwork = false;
    }
    btn.setAttribute("aria-checked", String(stageOn));
    for (const c of checkedCls) btn.classList.toggle(c, stageOn);
    for (const b of native) {
      const isChecked = b.getAttribute("aria-checked") === "true";
      for (const c of checkedCls) b.classList.toggle(c, isChecked && !stageOn);
    }
  }

  // Finds the expanded / full screen stage: the big positioned box around the main artwork.
  function findStage(group) {
    let scope = group;
    let media = null;
    const pick = (root) =>
      [...root.querySelectorAll("img, video")]
        .filter((m) => !m.closest("aside") && !m.closest('[data-testid="home-ad-video-asset"]') && m.clientWidth > 250)
        .sort((a, b) => b.clientWidth - a.clientWidth)[0];
    while (scope && scope !== document.body && !(media = pick(scope))) scope = scope.parentElement;
    if (!media || !scope) return null;
    // Use the top-level box holding the artwork (a sibling of the toolbar). Anything deeper is
    // inside the slide Spotify animates between songs, which would drag the visualizer with it.
    let e = media;
    while (e.parentElement && e.parentElement !== scope) e = e.parentElement;
    return e.parentElement === scope ? e : null;
  }

  let stageMissingSince = 0;
  let stageRetry = 0;

  // ---- mounting ----
  function mountAll() {
    const aside = document.querySelector('aside.NowPlayingView, aside[aria-label="Now playing view"]') ||
      document.querySelector('[data-testid="cover-drop-target"]')?.closest("aside");

    // Side panel: cover overlay.
    const host = aside?.querySelector('[data-testid="cover-drop-target"]') || aside?.querySelector('[data-testid="track-visual-enhancement"]');
    const img = host && [...host.querySelectorAll("img")].sort((a, b) => b.clientWidth - a.clientWidth)[0];
    if (img?.parentElement) ensureInstance("panel", img.parentElement);
    else dropInstance("panel");

    // Side panel: Canvas video replacement.
    const video = aside?.querySelector(".canvasVideoContainerNPV") ||
      // Spotify 1.3.13 hashed the Canvas class names: Canvas clips are the muted, looping videos (music videos are not).
      [...(aside?.querySelectorAll("video") || [])].filter((v) => v.clientWidth > 150 && v.loop && v.muted).map((v) => v.parentElement)[0];
    if (video) {
      ensureInstance("tall", video, () => aside.querySelector('[data-testid="track-visual-enhancement"]'));
      if (!pill.isConnected) document.body.appendChild(pill);
      applyPanelMode();
    } else {
      dropInstance("tall");
    }

    // Expanded / full screen view.
    const group = document.querySelector('[role="radiogroup"][aria-label="Media control options"]') ||
      [...document.querySelectorAll('[role="radiogroup"]')].find((g) => g.querySelector('button[value="artwork"]'));
    if (group) syncStageButton(group);
    const stage = group && stageOn && findStage(group);
    if (stage) {
      stageMissingSince = 0;
      ensureInstance("stage", stage);
    } else if (!group || !stageOn) {
      dropInstance("stage");
    } else {
      // The artwork can vanish for a moment mid-transition; don't tear down for that.
      stageMissingSince ||= performance.now();
      if (performance.now() - stageMissingSince > 1000) dropInstance("stage");
      else stageRetry ||= setTimeout(() => {
        stageRetry = 0;
        mountAll();
      }, 1050);
    }
  }

  const style = document.createElement("style");
  style.textContent = `
    canvas.npv-visualizer{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;border-radius:inherit;}
    canvas.npv-visualizer--panel{z-index:2;}
    canvas.npv-visualizer--tall{z-index:0;}
    canvas.npv-visualizer--stage{z-index:3;border-radius:0;}
    .npv-visualizer-pill{position:fixed;z-index:5;transform:translateX(-50%);display:flex;align-items:center;gap:6px;
      padding:6px 12px;border:0;border-radius:999px;background:rgba(0,0,0,.65);color:#fff;font:700 12px/1 var(--encore-body-font-stack, inherit);
      cursor:pointer;backdrop-filter:blur(8px);transition:background .15s, transform .15s;}
    .npv-visualizer-pill:hover{background:rgba(0,0,0,.85);transform:translateX(-50%) scale(1.04);}`;
  document.head.appendChild(style);

  let scheduled = false;
  new MutationObserver(() => {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        mountAll();
      });
    }
  }).observe(document.body, { childList: true, subtree: true });

  S.Player.addEventListener("songchange", onSongChange);
  onSongChange();
  mountAll();
  requestAnimationFrame(frame);
})();
