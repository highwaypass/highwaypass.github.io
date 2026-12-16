/*
 * corridor.js: shared logic for every pass page.
 *
 * Each page embeds its configuration as JSON in <script id="segment">; it is
 * generated from passes/<slug>.json by tools/build.py. See DESIGN.md.
 *
 * Data flow: sources (adapters) -> normalized items -> rows (one per landmark)
 * -> DOM, updated in place on every refresh.
 */
(() => {
  "use strict";

  const SEG = JSON.parse(document.getElementById("segment").textContent);
  const REFRESH_MS = (SEG.refreshMinutes || 2) * 60 * 1000;
  const MIN_GAP_MS = 20 * 1000; // don't reload on tab focus if we just loaded
  const SIDES = ["left", "right"];
  const AXIS = SEG.axis === "lat" ? "lat" : "lon";
  const CROSS = AXIS === "lat" ? "lon" : "lat";
  const SIGN = SEG.order === "desc" ? -1 : 1;

  const $ = (id) => document.getElementById(id);
  const els = {
    rows: $("corridorRows"),
    error: $("error"),
    camCount: $("camCount"),
    cmsCount: $("cmsCount"),
    chainChip: $("chainChip"),
    lastUpdated: $("lastUpdated")
  };

  // ------------------------------------------------------------ helpers

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const inBox = (lat, lon) => {
    const b = SEG.bbox;
    return Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
  };

  // Position down the page: increases from the first landmark to the last.
  const pageKey = (item) => SIGN * item[AXIS];
  const byPage = (a, b) => pageKey(a) - pageKey(b);

  const isOutOfService = (record) => String(record?.inService ?? "true").toLowerCase() === "false";

  const withCacheBuster = (url, token) => `${url}${url.includes("?") ? "&" : "?"}cb=${token}`;

  const todayIso = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  // Caltrans timestamps are local Pacific time with no zone; show them as given.
  const shortStamp = (date, time) => {
    if (!date || !time) return "";
    const hm = String(time).slice(0, 5);
    if (date === todayIso()) return hm;
    const [, m, d] = String(date).split("-");
    return `${m}/${d} ${hm}`;
  };

  // ------------------------------------------------------------ direction

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const TOKEN_RES = Object.fromEntries(SIDES.map((k) => [
    k,
    (SEG.sides[k].tokens || []).map((t) => new RegExp(`(^|[^A-Z0-9])${escapeRe(t.toUpperCase())}(?![A-Z0-9])`))
  ]));

  const sideFromKey = (key) => SIDES.find((k) => SEG.sides[k].key === key) || "both";

  // Returns "left", "right" or "both". The feed's direction field wins (exact
  // match); otherwise whole-word tokens in the name (EB, E/B, EASTBOUND, ...).
  const classify = (name, direction) => {
    const dir = String(direction || "").trim().toUpperCase();
    for (const k of SIDES) {
      if ((SEG.sides[k].direction || []).includes(dir)) return k;
    }
    const text = String(name || "").toUpperCase();
    for (const k of SIDES) {
      if (TOKEN_RES[k].some((re) => re.test(text))) return k;
    }
    return "both";
  };

  // ------------------------------------------------------------ adapters
  // Each adapter resolves to { cams, signs, chains, errors }. It never throws.

  const fetchJson = async (url) => {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };

  // Last good result per feed URL, so a failed refresh keeps showing old data.
  const lastGood = new Map();

  const loadFeed = async (url, label, normalize, errors) => {
    try {
      const items = normalize(await fetchJson(url));
      lastGood.set(url, items);
      return items;
    } catch (err) {
      const cached = lastGood.get(url);
      errors.push(`${label}: ${err.message || "network error"}${cached ? " (showing previous data)" : ""}`);
      return cached || [];
    }
  };

  const caltransUrl = (district, kind) =>
    `https://cwwp2.dot.ca.gov/data/d${district}/${kind}/${kind}StatusD${String(district).padStart(2, "0")}.json`;

  const caltrans = async (src) => {
    const route = src.route || SEG.route;
    const errors = [];
    const located = (record) => {
      const loc = record.location || {};
      const lat = Number(loc.latitude);
      const lon = Number(loc.longitude);
      return loc.route === route && inBox(lat, lon) ? { loc, lat, lon } : null;
    };

    const cctv = (d) => (payload) => (payload?.data || [])
      .map((row) => row?.cctv)
      .filter((cam) => cam && !isOutOfService(cam))
      .map((cam) => {
        const at = located(cam);
        const image = cam.imageData?.static?.currentImageURL;
        if (!at || !image) return null;
        return {
          id: `ct${d}-cctv-${cam.index ?? image}`,
          kind: "camera",
          title: at.loc.locationName || "Unnamed camera",
          lat: at.lat,
          lon: at.lon,
          side: classify(at.loc.locationName, at.loc.direction),
          image
        };
      })
      .filter(Boolean);

    const cms = (d) => (payload) => (payload?.data || [])
      .map((row) => row?.cms)
      .filter((sign) => sign && !isOutOfService(sign))
      .map((sign) => {
        const at = located(sign);
        if (!at) return null;
        const m = sign.message || {};
        const lines = (phase, n) => [1, 2, 3]
          .map((i) => m[phase]?.[`${phase}Line${i}`])
          .filter((line) => line && line.trim());
        const phase1 = lines("phase1");
        const phase2 = lines("phase2");
        if (!phase1.length && !phase2.length) return null;
        const posted = shortStamp(m.messageTimestamp?.messageDate, m.messageTimestamp?.messageTime);
        return {
          id: `ct${d}-cms-${sign.index ?? at.loc.locationName}`,
          kind: "cms",
          title: at.loc.locationName || "Unnamed sign",
          lat: at.lat,
          lon: at.lon,
          side: classify(at.loc.locationName, at.loc.direction),
          phase1,
          phase2,
          meta: posted ? `Posted ${posted}` : ""
        };
      })
      .filter(Boolean);

    const cc = (payload) => (payload?.data || [])
      .map((row) => row?.cc)
      .filter((point) => point && !isOutOfService(point))
      .map((point) => {
        const at = located(point);
        const status = point.statusData || {};
        if (!at || !status.status) return null;
        const code = String(status.status).toUpperCase();
        return {
          lat: at.lat,
          lon: at.lon,
          side: classify("", at.loc.direction),
          ...caltransLevel(code),
          description: status.statusDescription || "",
          since: shortStamp(status.statusTimestamp?.statusDate, status.statusTimestamp?.statusTime)
        };
      })
      .filter(Boolean);

    const jobs = [];
    for (const d of src.districts) {
      if (src.cctv !== false) jobs.push(loadFeed(caltransUrl(d, "cctv"), `Caltrans D${d} cameras`, cctv(d), errors).then((v) => ["cams", v]));
      if (src.cms !== false) jobs.push(loadFeed(caltransUrl(d, "cms"), `Caltrans D${d} signs`, cms(d), errors).then((v) => ["signs", v]));
      if (src.chains) jobs.push(loadFeed(caltransUrl(d, "cc"), `Caltrans D${d} chain controls`, cc, errors).then((v) => ["chains", v]));
    }
    const out = { cams: [], signs: [], chains: [], errors };
    for (const [key, items] of await Promise.all(jobs)) out[key].push(...items);
    return out;
  };

  // COtrip (CDOT) runs on the CARS 511 platform. Every layer has
  // <api>/<layer>/map-features (GeoJSON, CORS *) and a tiny <api>/<layer>/hash
  // that changes only when the data does, so a refresh normally costs one
  // ~75-byte request per layer instead of re-downloading the GeoJSON.
  const cotripCache = new Map(); // map-features URL -> { hash, items }

  const loadHashed = async (base, layer, query, label, normalize, errors) => {
    const qs = query ? `?${query}` : "";
    const url = `${base}/${layer}/map-features${qs}`;
    let hash = null;
    try {
      hash = (await fetchJson(`${base}/${layer}/hash${qs}`))?.hash || null;
    } catch {
      // No hash: fall through to a full load.
    }
    const cached = cotripCache.get(url);
    if (hash && cached && cached.hash === hash) return cached.items;
    const before = errors.length;
    const items = await loadFeed(url, label, normalize, errors);
    if (errors.length === before) cotripCache.set(url, { hash, items });
    return items;
  };

  // Epoch milliseconds -> "HH:MM" today, "MM/DD HH:MM" otherwise (local time).
  const msStamp = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const d = new Date(ms);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const md = `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
    return new Date().toDateString() === d.toDateString() ? hm : `${md} ${hm}`;
  };

  const stripTags = (s) => String(s || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();

  // Flatten Point / LineString / MultiLineString coordinates to [lon, lat] pairs.
  const flatCoords = (geometry) => {
    const out = [];
    const walk = (c) => {
      if (Array.isArray(c) && typeof c[0] === "number") out.push(c);
      else if (Array.isArray(c)) c.forEach(walk);
    };
    walk(geometry?.coordinates);
    return out;
  };

  const cotrip = async (src) => {
    const base = src.api || "https://api-511x-co.carsprogram.org";
    const route = src.route || SEG.route;
    const errors = [];
    // Route names vary between layers and even within one ("US 24", "US-24"),
    // so compare them with spaces and hyphens removed.
    const normRoute = (s) => String(s || "").toUpperCase().replace(/[\s-]+/g, "");
    const want = normRoute(route);
    const onRoute = (f) => {
      const p = f?.properties || {};
      const [lon, lat] = f?.geometry?.coordinates || [];
      return normRoute(p.route) === want && inBox(lat, lon) ? { p, lat, lon } : null;
    };
    // "US-6" → /^US[\s-]?6\b/: chain tooltips start "US 6 in both directions".
    const [, rPrefix = "", rNum = route] = /^([A-Za-z]+)[\s-]*(.*)$/.exec(route) || [];
    const routeStart = new RegExp(`^${escapeRe(rPrefix)}[\\s-]?${escapeRe(rNum)}\\b`, "i");

    const cameras = (payload) => (payload?.features || []).flatMap((f) => {
      const at = onRoute(f);
      if (!at || at.p.public === false) return [];
      const views = (at.p.views || []).filter((v) => !v.broken);
      return views.map((v, i) => {
        const image = v.type === "STILL_IMAGE" ? v.url : v.videoPreviewUrl;
        if (!image || !/^https:\/\//.test(image)) return null;
        return {
          id: `co-cam-${at.p.id}-${i}`,
          kind: "camera",
          title: views.length > 1 && v.name && v.name !== at.p.name ? `${at.p.name} (${v.name})` : at.p.name,
          lat: at.lat,
          lon: at.lon,
          side: classify(at.p.name, ""),
          image
        };
      }).filter(Boolean);
    });

    // Sign faces come as rendered GIFs (pages[].lines[] holds the image URL).
    // Text lines are handled too, in case the feed ever sends them.
    const signs = (payload) => (payload?.features || []).map((f) => {
      const at = onRoute(f);
      if (!at || at.p.status !== "DISPLAYING_MESSAGE") return null;
      const lines = (at.p.pages || []).flatMap((pg) => pg.lines || []).filter((l) => l && String(l).trim());
      if (!lines.length) return null;
      const image = lines.find((l) => /^https:\/\//.test(l));
      const item = {
        id: `co-cms-${at.p.id}`,
        kind: "cms",
        title: at.p.name || "Unnamed sign",
        lat: at.lat,
        lon: at.lon,
        side: classify(at.p.name, at.p.signFacingDirection),
        meta: msStamp(at.p.updated) ? `Updated ${msStamp(at.p.updated)}` : ""
      };
      if (image) return { ...item, image };
      return { ...item, phase1: lines.slice(0, 3), phase2: lines.slice(3, 6) };
    }).filter(Boolean);

    // Traction / chain law events cover a stretch of road. Badge every
    // landmark inside the stretch (or the nearest one for a short stretch).
    const chains = (payload) => {
      const points = [];
      (payload?.features || []).forEach((f) => {
        const p = f?.properties || {};
        const text = stripTags(p.tooltip || p.title);
        if (!routeStart.test(text)) return;
        const coords = flatCoords(f.geometry).filter(([lon, lat]) => inBox(lat, lon));
        if (!coords.length) return;
        const truck = /commercial|CMV/i.test(text);
        const law = truck
          ? { level: 0, truck: true, rank: 2, short: "chains", label: "Commercial vehicle chain law", showAlone: true }
          : /chain law/i.test(text)
            ? { level: 3, truck: false, rank: 0, short: "Chains", label: "Chain law", chip: "Chain law" }
            : /traction law/i.test(text)
              ? { level: 1, truck: false, rank: 0, short: "Traction", label: "Traction law", chip: "Traction law" }
              : null;
        if (!law) return;
        const side = /both directions/i.test(text) ? "both" : classify(text, "");
        const point = { ...law, side, description: text, since: msStamp(p.startTime?.time) };
        const vals = coords.map((c) => (AXIS === "lat" ? c[1] : c[0]));
        const lo = Math.min(...vals);
        const hi = Math.max(...vals);
        const covered = SEG.landmarks.filter((lm) => lm[AXIS] >= lo && lm[AXIS] <= hi);
        if (covered.length) {
          covered.forEach((lm) => points.push({ ...point, lat: lm.lat, lon: lm.lon }));
        } else {
          const mid = coords[Math.floor(coords.length / 2)];
          points.push({ ...point, lat: mid[1], lon: mid[0] });
        }
      });
      // A successful load with nothing posted means "no controls", not "n/a".
      if (!points.some((p) => !p.truck)) {
        const lm = SEG.landmarks[0];
        points.push({ level: 0, truck: false, rank: 0, short: "clear", label: "No traction or chain law",
          description: `No traction or chain law posted on ${route} here`, since: "", side: "both", lat: lm.lat, lon: lm.lon });
      }
      return points;
    };

    const jobs = [];
    if (src.cctv !== false) jobs.push(loadHashed(base, "cameras", "", "COtrip cameras", cameras, errors).then((v) => ["cams", v]));
    if (src.cms !== false) jobs.push(loadHashed(base, "signs", "", "COtrip signs", signs, errors).then((v) => ["signs", v]));
    if (src.chains) jobs.push(loadHashed(base, "events", "eventClassifications=chainLaws", "COtrip chain/traction law", chains, errors).then((v) => ["chains", v]));
    const out = { cams: [], signs: [], chains: [], errors };
    for (const [key, items] of await Promise.all(jobs)) out[key].push(...items);
    return out;
  };

  // NMRoads (NMDOT). The site's own JS uses JSONP, but the same endpoints
  // return plain JSON with CORS *, so we fetch them (no remote script runs).
  // Records have no route field: keep those whose name mentions the route.
  // snapshotFile is http:// (mixed content), so images use GetCameraImage.
  const nmroads = async (src) => {
    const base = src.api || "https://nmroads.com/RealMapWAR";
    const route = src.route || SEG.route;
    const onRoute = new RegExp(`(^|[^A-Z0-9])${escapeRe(route.toUpperCase())}(?![0-9])`);
    const errors = [];

    const cameras = (payload) => (payload?.cameraInfo || [])
      .filter((c) => c && c.enabled !== false && !c.demo && c.name)
      .map((c) => {
        const lat = Number(c.lat);
        const lon = Number(c.lon);
        const title = c.title || c.name;
        if (!inBox(lat, lon) || !onRoute.test(`${title} ${c.name}`.toUpperCase())) return null;
        return {
          id: `nm-cam-${c.name}`,
          kind: "camera",
          title,
          lat,
          lon,
          side: classify(title, ""),
          image: `${base}/GetCameraImage?ts=0&cameraName=${encodeURIComponent(c.name)}`
        };
      })
      .filter(Boolean);

    const signs = (payload) => (payload?.messageSigns || [])
      .filter((s) => s && !s.testOrDemo && s.name)
      .map((s) => {
        const lat = Number(s.latitude);
        const lon = Number(s.longitude);
        if (!inBox(lat, lon) || !onRoute.test(s.name.toUpperCase())) return null;
        const lines = String(s.signText || "").split(/<br\s*\/?>/i).map(stripTags).filter(Boolean);
        if (!lines.length) return null;
        const posted = msStamp(Number(s.updateTime));
        return {
          id: `nm-cms-${s.deviceid || s.name}`,
          kind: "cms",
          title: s.name,
          lat,
          lon,
          side: classify(s.name, ""),
          phase1: lines.slice(0, 3),
          phase2: lines.slice(3, 6),
          meta: posted ? `Posted ${posted}` : ""
        };
      })
      .filter(Boolean);

    const jobs = [];
    if (src.cctv !== false) jobs.push(loadFeed(`${base}/GetCameraInfo`, "NMRoads cameras", cameras, errors).then((v) => ["cams", v]));
    if (src.cms !== false) jobs.push(loadFeed(`${base}/GetMessageSigns`, "NMRoads signs", signs, errors).then((v) => ["signs", v]));
    const out = { cams: [], signs: [], chains: [], errors };
    for (const [key, items] of await Promise.all(jobs)) out[key].push(...items);
    return out;
  };

  // A camera list copied at build time (no CORS or needs an API key). Images
  // load with a plain <img>, which doesn't need CORS.
  const staticCams = async (src) => ({
    cams: (src.cameras || []).map((cam) => ({
      id: `st-${cam.filename || cam.image}`,
      kind: "camera",
      title: cam.title,
      lat: Number(cam.lat),
      lon: Number(cam.lon),
      side: sideFromKey(cam.side),
      image: cam.filename ? (src.imageBase || "") + encodeURIComponent(cam.filename) : cam.image
    })).filter((cam) => cam.image && Number.isFinite(cam.lat) && Number.isFinite(cam.lon)),
    signs: [],
    chains: [],
    errors: []
  });

  const ADAPTERS = { caltrans, cotrip, nmroads, static: staticCams };

  const runSource = (src) => {
    const adapter = ADAPTERS[src.type];
    if (!adapter) return Promise.resolve({ cams: [], signs: [], chains: [], errors: [`unknown source type "${src.type}"`] });
    return adapter(src).catch((err) => ({ cams: [], signs: [], chains: [], errors: [`${src.type}: ${err.message}`] }));
  };

  // ------------------------------------------------------------ rows

  const LANDMARKS = SEG.landmarks;

  // Nearest landmark along the road axis; the cross axis only breaks ties.
  const nearestLandmark = (item) => {
    let best = 0;
    let bestDistance = Infinity;
    LANDMARKS.forEach((lm, i) => {
      const cross = Number.isFinite(lm[CROSS]) ? Math.abs(item[CROSS] - lm[CROSS]) * 1e-3 : 0;
      const distance = Math.abs(item[AXIS] - lm[AXIS]) + cross;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    });
    return best;
  };

  const buildRows = (cams, signs, chains) => {
    const rows = LANDMARKS.map(() => ({ left: [], right: [], chains: { left: [], right: [] } }));
    [...cams, ...signs].sort(byPage).forEach((item) => {
      const row = rows[nearestLandmark(item)];
      // Items with no known direction go to the shorter side of their row.
      const side = item.side === "both" ? (row.left.length <= row.right.length ? "left" : "right") : item.side;
      row[side].push(item);
    });
    chains.forEach((point) => {
      const row = rows[nearestLandmark(point)];
      (point.side === "both" ? SIDES : [point.side]).forEach((s) => row.chains[s].push(point));
    });
    return rows;
  };

  // ------------------------------------------------------------ chain control

  // Chain points are normalized by each adapter:
  //   { level 0-3 (passenger severity; drives the r1..r3 colors), truck (bool),
  //     rank (truck severity), short (badge text), label, chip?, description,
  //     since, side, lat, lon }
  const PASSENGER = { "R-0": 0, "R-1": 1, "R-2": 2, "R-3": 3 };
  const TRUCK = { MIN: 1, MAX: 2, TTA: 3 };

  const caltransLevel = (code) => (code in PASSENGER
    ? { level: PASSENGER[code], truck: false, rank: 0, short: code, label: code, chip: `Chains ${code}` }
    : { level: 0, truck: true, rank: TRUCK[code] || 0, short: code, label: code });

  // Highest passenger level and highest truck level among some points.
  const summarize = (points) => {
    let passenger = null;
    let truck = null;
    points.forEach((p) => {
      if (!p.truck) {
        if (!passenger || p.level > passenger.level) passenger = p;
      } else if (!truck || p.rank > truck.rank) {
        truck = p;
      }
    });
    return { passenger, truck, level: passenger ? passenger.level : 0 };
  };

  const ccTitle = (p) => `${p.label}${p.since ? ` since ${p.since}` : ""}: ${p.description}`;

  const renderLandmarkChains = (container, chains) => {
    const badges = [];
    let truck = null;
    SIDES.forEach((s) => {
      const sum = summarize(chains[s]);
      if (sum.level > 0) {
        const badge = el("span", `cc r${sum.level}`, `${SEG.sides[s].abbr} ${sum.passenger.short}`);
        badge.title = ccTitle(sum.passenger);
        badges.push(badge);
      }
      if (sum.truck && (!truck || sum.truck.rank > truck.rank)) truck = sum.truck;
    });
    if (truck && (badges.length || truck.showAlone)) {
      const badge = el("span", "cc truck", `Trucks ${truck.short}`);
      badge.title = ccTitle(truck);
      badges.push(badge);
    }
    container.replaceChildren(...badges);
    container.classList.toggle("hidden", !badges.length);
  };

  // Sources may cover only part of the pass (e.g. Siskiyou: Caltrans = CA side).
  const CHAIN_SCOPE = SEG.sources.filter((s) => s.chains && s.chainsScope).map((s) => s.chainsScope).join(", ");

  const renderChainChip = (chains, hasChainSource) => {
    const chip = els.chainChip;
    if (!chip) return;
    if (!hasChainSource) {
      chip.classList.add("hidden");
      return;
    }
    const all = summarize(chains);
    const bySide = SIDES.map((s) => summarize(chains.filter((p) => p.side === s || p.side === "both")));
    let text;
    if (!chains.length) {
      text = "Chain status n/a";
    } else if (all.level === 0) {
      text = all.truck?.showAlone ? `Trucks: ${all.truck.label.toLowerCase()}` : "No chain controls";
    } else if (bySide[0].level !== bySide[1].level) {
      const caltransStyle = chains.every((p) => p.truck || /^R-\d$/.test(p.short));
      const none = caltransStyle ? "R-0" : "clear";
      text = (caltransStyle ? "Chains " : "") +
        SIDES.map((s, i) => `${SEG.sides[s].abbr} ${bySide[i].level ? bySide[i].passenger.short : none}`).join(" / ");
    } else {
      text = all.passenger.chip || all.passenger.label;
    }
    if (all.truck && all.level > 0) text += ` · Trucks ${all.truck.short}`;
    chip.textContent = CHAIN_SCOPE ? `${CHAIN_SCOPE}: ${text}` : text;
    chip.title = all.level ? ccTitle(all.passenger) : all.truck?.showAlone ? ccTitle(all.truck) : "";
    const level = all.level || (all.truck?.showAlone ? 1 : 0);
    chip.className = `chip chain ${chains.length ? (level ? `r${level}` : "none") : ""}`;
  };

  // ------------------------------------------------------------ DOM

  // Built once: one row per landmark. Refreshes only swap the side contents.
  const rowEls = LANDMARKS.map((lm) => {
    const row = el("div", "row");
    const left = el("section", "side");
    left.setAttribute("aria-label", `${SEG.sides.left.label} at ${lm.name}`);
    const right = el("section", "side");
    right.setAttribute("aria-label", `${SEG.sides.right.label} at ${lm.name}`);
    const landmark = el("aside", "landmark");
    const chains = el("div", "chains hidden");
    landmark.append(el("p", "name", lm.name), el("p", "hint", lm.hint || ""), chains);
    row.append(left, landmark, right);
    els.rows.append(row);
    return { row, left, right, chains };
  });

  const cards = new Map(); // item id -> card handle

  const dirBadge = (badge, item) => {
    if (item.side === "both") {
      badge.textContent = `${SEG.sides.left.abbr}/${SEG.sides.right.abbr}`;
      badge.className = "dir unknown";
      badge.title = "Direction not reported";
    } else {
      badge.textContent = SEG.sides[item.side].abbr;
      badge.className = "dir";
      badge.title = SEG.sides[item.side].label;
    }
  };

  const cardShell = (kind) => {
    const card = el("article", `item ${kind === "camera" ? "cam" : "cms"}`);
    const body = el("div", "itemBody");
    const head = el("div", "itemHead");
    const title = el("p", "itemTitle");
    const badge = el("span", "dir");
    const meta = el("p", "itemMeta hidden");
    head.append(title, badge);
    body.append(head);
    return { card, body, title, badge, meta };
  };

  const setMeta = (handle, text) => {
    handle.meta.textContent = text || "";
    handle.meta.classList.toggle("hidden", !text);
  };

  const createCamera = () => {
    const h = cardShell("camera");
    h.link = el("a");
    h.link.target = "_blank";
    h.link.rel = "noopener noreferrer";
    h.img = el("img");
    h.img.decoding = "async";
    h.img.referrerPolicy = "no-referrer";
    h.img.width = 640;
    h.img.height = 480;
    h.img.addEventListener("error", () => h.card.classList.add("stale"));
    h.link.append(h.img);
    h.card.append(h.link, h.body);
    h.body.append(h.meta);
    return h;
  };

  // First load sets src directly; refreshes preload the new frame and swap it
  // in only when it has loaded, so cards don't flash or jump.
  const setImage = (h, url) => {
    if (!h.img.getAttribute("src")) {
      h.img.src = url;
      return;
    }
    const next = new Image();
    next.referrerPolicy = "no-referrer";
    next.onload = () => {
      h.img.src = url;
      h.card.classList.remove("stale");
    };
    next.onerror = () => h.card.classList.add("stale");
    next.src = url;
  };

  const updateCamera = (h, item, token) => {
    const url = withCacheBuster(item.image, token);
    h.title.textContent = item.title;
    h.img.alt = `${item.title}, ${SEG.route} traffic camera`;
    h.link.href = url;
    h.link.setAttribute("aria-label", `Open full image: ${item.title}`);
    dirBadge(h.badge, item);
    setImage(h, url);
  };

  const createSign = () => {
    const h = cardShell("cms");
    h.msg = el("div", "msg");
    h.body.append(h.msg, h.meta);
    h.card.append(h.body);
    return h;
  };

  // Some feeds (COtrip) publish the sign face as a rendered, often animated,
  // GIF instead of text. It goes in the same black panel as text signs.
  const signImage = (h, item) => {
    h.msg.className = "msg msgImage";
    let img = h.msg.querySelector("img");
    if (!img) {
      img = el("img");
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => h.card.classList.add("stale"));
      img.addEventListener("load", () => h.card.classList.remove("stale"));
      h.msg.replaceChildren(img);
    }
    img.alt = item.alt || `Sign message: ${item.title}`;
    // The URL changes when the message changes, so only swap on a new URL.
    if (img.getAttribute("src") !== item.image) img.src = item.image;
  };

  const updateSign = (h, item) => {
    h.title.textContent = item.title;
    dirBadge(h.badge, item);
    if (item.image) {
      signImage(h, item);
      setMeta(h, item.meta);
      return;
    }
    const column = (lines) => {
      const col = el("div", "msgCol");
      col.append(...lines.map((line) => el("div", "msgLine", line)));
      return col;
    };
    if (item.phase2.length) {
      h.msg.className = "msg twoPages";
      h.msg.replaceChildren(column(item.phase1), column(item.phase2));
    } else {
      h.msg.className = "msg";
      h.msg.replaceChildren(...item.phase1.map((line) => el("div", "msgLine", line)));
    }
    setMeta(h, item.meta);
  };

  const cardFor = (item, token) => {
    let h = cards.get(item.id);
    if (!h || h.kind !== item.kind) {
      h = item.kind === "camera" ? createCamera() : createSign();
      h.kind = item.kind;
      cards.set(item.id, h);
    }
    if (item.kind === "camera") updateCamera(h, item, token);
    else updateSign(h, item);
    return h.card;
  };

  const render = (rows, token) => {
    const seen = new Set();
    rows.forEach((row, i) => {
      const dom = rowEls[i];
      SIDES.forEach((s) => {
        dom[s].replaceChildren(...row[s].map((item) => {
          seen.add(item.id);
          return cardFor(item, token);
        }));
      });
      renderLandmarkChains(dom.chains, row.chains);
      dom.row.classList.toggle("empty", !row.left.length && !row.right.length);
    });
    for (const id of cards.keys()) {
      if (!seen.has(id)) cards.delete(id);
    }
  };

  // Drop duplicate ids (e.g. the same camera listed twice in a feed).
  const unique = (items) => [...new Map(items.map((item) => [item.id, item])).values()];

  // ------------------------------------------------------------ load loop

  let loading = false;
  let lastLoad = 0;
  let timer = 0;

  const schedule = () => {
    clearTimeout(timer);
    if (document.visibilityState === "visible") timer = setTimeout(load, REFRESH_MS);
  };

  async function load() {
    if (loading) return;
    loading = true;
    clearTimeout(timer);
    try {
      const results = await Promise.all(SEG.sources.map(runSource));
      const cams = unique(results.flatMap((r) => r.cams));
      const signs = unique(results.flatMap((r) => r.signs));
      const chains = results.flatMap((r) => r.chains);
      const errors = results.flatMap((r) => r.errors);

      els.camCount.textContent = `${cams.length} cams`;
      els.cmsCount.textContent = `${signs.length} signs`;
      // Pages whose sources can't carry signs (camera snapshots only) hide the chip.
      els.cmsCount.classList.toggle("hidden", !SEG.sources.some((s) => s.type !== "static" && s.cms !== false));
      // Pages whose sources carry no cameras (cctv: false everywhere) hide the camera chip.
      els.camCount.classList.toggle("hidden", !SEG.sources.some((s) => s.type === "static" || s.cctv !== false));
      renderChainChip(chains, SEG.sources.some((s) => s.chains));
      els.lastUpdated.textContent = `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;

      render(buildRows(cams, signs, chains), Date.now());

      els.error.textContent = errors.length ? `Some data could not be loaded: ${errors.join(" | ")}` : "";
      els.error.classList.toggle("hidden", !errors.length);
    } finally {
      loading = false;
      lastLoad = Date.now();
      schedule();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") {
      clearTimeout(timer);
    } else if (Date.now() - lastLoad > MIN_GAP_MS) {
      load();
    } else {
      schedule();
    }
  });

  load();
})();
