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
    updated: $("lastUpdated").parentElement,
    camCount: $("camCount"),
    cmsCount: $("cmsCount"),
    chainTile: $("chainTile"),
    chainMeaning: $("chainMeaning"),
    elevSign: $("elevSign"),
    lastUpdated: $("lastUpdated")
  };

  // ------------------------------------------------------------ helpers

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const outLink = (text, url) => {
    const a = el("a", "", `${text} \u2197`);
    a.href = url;
    a.rel = "noopener";
    return a;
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
  // An error is { kind: "cams"|"signs"|"chains", label, detail, since }: since is
  // the load time (ms) of the previous data still shown, or null when there is none.

  // A feed that hangs counts as failed, so the page can say so.
  const FEED_TIMEOUT_MS = 30 * 1000;
  const timeout = () => (AbortSignal.timeout ? AbortSignal.timeout(FEED_TIMEOUT_MS) : undefined);

  const getJson = async (url, options) => {
    const response = await fetch(url, { ...options, signal: timeout() });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  const fetchJson = (url) => getJson(url, { cache: "no-store" });

  // The record list of a feed. A reply without one is a broken feed, not an
  // empty one: reading it as "nothing posted" would show a false all-clear.
  const listOf = (list) => {
    if (!Array.isArray(list)) throw new Error("unexpected data");
    return list;
  };

  // Last good result per feed URL, so a failed refresh keeps showing old data.
  const lastGood = new Map(); // url -> { items, at }

  const loadFeed = async (url, kind, label, normalize, errors) => {
    try {
      const items = normalize(await fetchJson(url));
      lastGood.set(url, { items, at: Date.now() });
      return items;
    } catch (err) {
      const cached = lastGood.get(url);
      const detail = err.name === "TimeoutError" ? "no answer" : err.message || "network error";
      errors.push({ kind, label, detail, since: cached ? cached.at : null });
      return cached ? cached.items : [];
    }
  };

  // Caltrans sign text arrives HTML-escaped ("DON&apos;T"). One pass, so "&amp;lt;"
  // becomes "&lt;" and no further; the result only ever goes into textContent.
  const ENTITIES = { apos: "'", "#39": "'", quot: '"', lt: "<", gt: ">", amp: "&" };
  const unescapeText = (s) => String(s).replace(/&(apos|#39|quot|lt|gt|amp);/gi, (_, name) => ENTITIES[name.toLowerCase()]);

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

    const cctv = (d) => (payload) => listOf(payload?.data)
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

    const cms = (d) => (payload) => listOf(payload?.data)
      .map((row) => row?.cms)
      .filter((sign) => sign && !isOutOfService(sign))
      .map((sign) => {
        const at = located(sign);
        if (!at) return null;
        const m = sign.message || {};
        const lines = (phase, n) => [1, 2, 3]
          .map((i) => m[phase]?.[`${phase}Line${i}`])
          .filter((line) => line && line.trim())
          .map(unescapeText);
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

    const cc = (payload) => listOf(payload?.data)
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
      if (src.cctv !== false) jobs.push(loadFeed(caltransUrl(d, "cctv"), "cams", `Caltrans D${d} cameras`, cctv(d), errors).then((v) => ["cams", v]));
      if (src.cms !== false) jobs.push(loadFeed(caltransUrl(d, "cms"), "signs", `Caltrans D${d} signs`, cms(d), errors).then((v) => ["signs", v]));
      if (src.chains) jobs.push(loadFeed(caltransUrl(d, "cc"), "chains", `Caltrans D${d} chain controls`, cc, errors).then((v) => ["chains", v]));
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

  const loadHashed = async (base, layer, query, kind, label, normalize, errors) => {
    const qs = query ? `?${query}` : "";
    const url = `${base}/${layer}/map-features${qs}`;
    let hash = null;
    try {
      hash = (await fetchJson(`${base}/${layer}/hash${qs}`))?.hash || null;
    } catch {
      // No hash: fall through to a full load.
    }
    const cached = cotripCache.get(url);
    if (hash && cached && cached.hash === hash) {
      lastGood.set(url, { items: cached.items, at: Date.now() }); // unchanged, so still current
      return cached.items;
    }
    const before = errors.length;
    const items = await loadFeed(url, kind, label, normalize, errors);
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

    const cameras = (payload) => listOf(payload?.features).flatMap((f) => {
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
    const signs = (payload) => listOf(payload?.features).map((f) => {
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
      listOf(payload?.features).forEach((f) => {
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
    if (src.cctv !== false) jobs.push(loadHashed(base, "cameras", "", "cams", "COtrip cameras", cameras, errors).then((v) => ["cams", v]));
    if (src.cms !== false) jobs.push(loadHashed(base, "signs", "", "signs", "COtrip signs", signs, errors).then((v) => ["signs", v]));
    if (src.chains) jobs.push(loadHashed(base, "events", "eventClassifications=chainLaws", "chains", "COtrip chain/traction law", chains, errors).then((v) => ["chains", v]));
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
    if (src.cctv !== false) jobs.push(loadFeed(`${base}/GetCameraInfo`, "cams", "NMRoads cameras", cameras, errors).then((v) => ["cams", v]));
    if (src.cms !== false) jobs.push(loadFeed(`${base}/GetMessageSigns`, "signs", "NMRoads signs", signs, errors).then((v) => ["signs", v]));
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

  // Who publishes each live source, and where a driver can check it directly.
  const AGENCIES = {
    caltrans: { name: "Caltrans", site: "Caltrans QuickMap", url: "https://quickmap.dot.ca.gov/" },
    cotrip: { name: "COtrip", site: "COtrip", url: "https://www.cotrip.org/" },
    nmroads: { name: "NMRoads", site: "NMRoads", url: "https://www.nmroads.com/" }
  };

  const runSource = async (src) => {
    const failed = (detail) => ({
      cams: [], signs: [], chains: [],
      errors: ["cams", "signs", ...(src.chains ? ["chains"] : [])].map((kind) => ({ kind, label: src.type, detail, since: null }))
    });
    const adapter = ADAPTERS[src.type];
    const out = await (adapter
      ? adapter(src).catch((err) => failed(err.message))
      : failed("unknown source type"));
    out.errors.forEach((e) => { e.agency = AGENCIES[src.type]; });
    return out;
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

  const SVG = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs, className) => {
    const node = document.createElementNS(SVG, tag);
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
    if (className) node.setAttribute("class", className);
    return node;
  };

  // A tire; wrapped in chains, with the level in the middle, while a restriction
  // is posted, with a check mark when there is none, or a question mark when the
  // status is unknown. All shapes are static.
  const tireIcon = (restricted, mark) => {
    const svg = svgEl("svg", { viewBox: "0 0 64 64", "aria-hidden": "true" }, "tire");
    svg.append(svgEl("circle", { cx: 32, cy: 32, r: 22 }, "ring"));
    if (!restricted && !mark) {
      svg.append(svgEl("path", { d: "M22 33l7 7 14-15" }, "mark"));
      return svg;
    }
    for (let angle = 0; restricted && angle < 360; angle += 45) {
      svg.append(svgEl("path", { d: "M24 6 40 14M40 6 24 14", transform: `rotate(${angle} 32 32)` }, "link"));
    }
    if (mark) {
      const text = svgEl("text", { x: 32, y: 38, "text-anchor": "middle" }, "level");
      text.textContent = mark;
      svg.append(text);
    }
    return svg;
  };

  // What each level asks for, from
  // https://dot.ca.gov/travel/winter-driving-tips/chain-controls (2026-12-21).
  const CALTRANS_MEANING = {
    1: "R-1: chains required, except on cars and light trucks under 6,000 lb with snow tires on at least two drive wheels. Those must carry chains.",
    2: "R-2: chains required, except on 4WD/AWD with snow-tread tires on all four wheels. Those must carry chains.",
    3: "R-3: chains required on all vehicles, no exceptions."
  };

  const setMeaning = (text) => {
    if (!els.chainMeaning) return;
    els.chainMeaning.textContent = text || "";
    els.chainMeaning.classList.toggle("hidden", !text);
  };

  // The tile under the pass name: the worst passenger level on the pass, trucks
  // and directions in the detail line. Green only when every chain feed loaded
  // and reported no restriction; a gap in the data never looks like an all-clear.
  // Pages with no chain source have no tile element.
  const renderChainTile = (chains, errors) => {
    const tile = els.chainTile;
    if (!tile) return;
    const failed = errors.filter((e) => e.kind === "chains");
    const old = failed.filter((e) => e.since).map((e) => e.since);
    const all = summarize(chains);
    const bySide = SIDES.map((s) => summarize(chains.filter((p) => p.side === s || p.side === "both")));
    const trucksOnly = all.level === 0 && Boolean(all.truck?.showAlone);
    const restricted = all.level > 0 || trucksOnly;
    if (!restricted && (failed.length || !chains.length)) {
      setMeaning("");
      const agency = failed[0]?.agency || AGENCIES[SEG.sources.find((s) => s.chains)?.type];
      const line = el("span", "", [CHAIN_SCOPE, old.length === failed.length && old.length
        ? `none posted at ${msStamp(Math.min(...old))}` : ""].filter(Boolean).map((s) => `${s} · `).join(""));
      if (agency) line.append(outLink(`Check ${agency.site}`, agency.url));
      const box = el("div");
      box.append(el("b", "", "Chain status unavailable"), line);
      tile.replaceChildren(tireIcon(false, "?"), box);
      tile.className = "chainTile unknown";
      tile.title = "";
      els.elevSign?.classList.add("slate");
      return;
    }
    const caltransStyle = chains.every((p) => p.truck || /^R-\d$/.test(p.short));
    const detail = [];
    let title;
    if (!restricted) {
      title = "No chain controls";
      if (!CHAIN_SCOPE) detail.push("Both directions");
    } else if (trucksOnly) {
      title = all.truck.label;
      detail.push("Trucks only");
    } else {
      title = caltransStyle ? "Chains required" : all.passenger.label;
      if (bySide[0].level !== bySide[1].level) {
        detail.push(SIDES.map((s, i) => `${SEG.sides[s].abbr} ${bySide[i].level ? bySide[i].passenger.short : failed.length ? "unknown" : caltransStyle ? "R-0" : "clear"}`).join(" · "));
      } else if (caltransStyle) {
        detail.push(all.passenger.short);
      }
      if (all.truck && all.level > 0) detail.push(`Trucks ${all.truck.short}`);
      const since = (all.level ? all.passenger : all.truck).since;
      if (since) detail.push(`since ${since}`);
    }
    if (old.length) detail.push(`as of ${msStamp(Math.min(...old))}`);
    if (failed.length > old.length) detail.push("some data missing");
    if (CHAIN_SCOPE) detail.unshift(CHAIN_SCOPE);
    const level = all.level || (trucksOnly ? 1 : 0);
    setMeaning(caltransStyle ? CALTRANS_MEANING[all.level] : "");
    const mark = caltransStyle && all.level ? `R${all.level}` : "";

    const text = el("div");
    text.append(el("b", "", title), el("span", "", detail.join(" · ")));
    tile.replaceChildren(tireIcon(restricted, mark), text);
    tile.className = `chainTile ${level ? `r${level}` : "none"}`;
    tile.title = all.level ? ccTitle(all.passenger) : trucksOnly ? ccTitle(all.truck) : "";
    els.elevSign?.classList.toggle("slate", restricted);
  };

  // ------------------------------------------------------------ feed status

  const KINDS = { chains: "chain status", cams: "cameras", signs: "message signs" };

  // The banner under the header: what is missing and where to look instead,
  // one line per agency, with the technical detail last.
  const renderErrors = (errors) => {
    const lines = [...new Set(errors.map((e) => e.agency))].map((agency) => {
      const mine = errors.filter((e) => e.agency === agency);
      const gone = Object.keys(KINDS).filter((k) => mine.some((e) => e.kind === k)).map((k) => KINDS[k]);
      const what = gone.length > 1 ? `${gone.slice(0, -1).join(", ")} and ${gone[gone.length - 1]}` : gone[0];
      const old = mine.filter((e) => e.since).map((e) => e.since);
      const line = el("p");
      line.append(el("b", "", `${agency ? `${agency.name} data isn't` : "Some data isn't"} fully loading: ${what}.`), " ");
      if (old.length) line.append(`Older data from ${msStamp(Math.min(...old))} is shown where we have it. `);
      if (agency) line.append(outLink(`Check ${agency.site}`, agency.url));
      return line;
    });
    if (errors.length) lines.push(el("small", "", errors.map((e) => `${e.label}: ${e.detail}`).join(" | ")));
    els.error.replaceChildren(...lines);
    els.error.classList.toggle("hidden", !errors.length);
  };

  // The time moves only when everything loaded, so it never vouches for old data.
  let lastFull = 0;
  const renderUpdated = (errors, anything) => {
    if (!errors.length) lastFull = Date.now();
    els.updated.classList.toggle("warn", errors.length > 0);
    els.lastUpdated.textContent = !errors.length ? `Updated ${msStamp(lastFull)}`
      : !anything ? "Live data not loading"
        : `Some data missing${lastFull ? ` · last full update ${msStamp(lastFull)}` : ""}`;
  };

  // "14 message signs"; the generic wording stays if nothing loaded.
  const setCount = (node, n, noun) => {
    if (node) node.textContent = n ? `${n} ${noun}${n === 1 ? "" : "s"}` : node.dataset.generic;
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
    h.link.append(h.img);
    h.card.append(h.link, h.body);
    h.body.append(h.meta);
    Object.assign(h, { url: "", tried: "", src: "", at: null, down: false, failed: false, checked: false, busy: false, near: !watcher });
    byCard.set(h.card, h);
    watcher?.observe(h.card);
    return h;
  };

  // ---- camera pictures: load near the screen, spot "no feed" cards, show age

  const IMAGE_TIMEOUT_MS = 60 * 1000; // phones on a slow connection still get their picture
  const NEAR_PX = 1500; // load this far above and below the screen
  const AGED_MS = 20 * 60 * 1000;
  const OLD_MS = 2 * 60 * 60 * 1000;

  // "No live camera" cards that have a size no real camera on that host uses.
  // Colorado's real cameras are 352x240 too, so always match host and size.
  // tools/check_site.py reads this table and checks it against every camera.
  const CARD_SIZES = {
    "511.idaho.gov": ["540x330"],
    "udottraffic.utah.gov": ["540x330"],
    "www.az511.gov": ["540x330"],
    "www.nvroads.com": ["540x330", "352x240"]
  };

  // Hosts whose images the page may read (CORS): one fetch gives the date and the picture.
  const CALTRANS_HOST = "cwwp2.dot.ca.gov";
  const COTRIP_HOST = "cocam.carsprogram.org";
  const READABLE = new Set([CALTRANS_HOST, COTRIP_HOST]);

  // COtrip's CDN can hold a copy without the permission header, and keeps it for
  // as long as the file doesn't change: the oldest pictures are the ones that
  // couldn't be dated. It ignores the query, so spell the path differently (first
  // letter of the file name as %XX) to get a copy of our own, with the header.
  const readableUrl = (url, host) => (host !== COTRIP_HOST ? url
    : url.replace(/\/(\w)([^/?]*(?:\?.*)?)$/, (_, c, rest) => `/%${c.charCodeAt(0).toString(16).toUpperCase()}${rest}`));

  // Caltrans cards ("Temporarily Unavailable", "Down for Construction") are the
  // size of its real images: a white sheet with navy text above the time bar.
  // Snow can be as white, but has no navy.
  const isCaltransCard = (img) => {
    const w = 320;
    const h = 238;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, 260);
    const px = ctx.getImageData(0, 0, w, h).data;
    let white = 0;
    let navy = 0;
    for (let i = 0; i < px.length; i += 4) {
      const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
      if (r > 240 && g > 240 && b > 240) white += 1;
      else if (b > 90 && r < 90 && g < 90 && b - r > 50) navy += 1;
    }
    return white / (w * h) > 0.85 && navy / (w * h) > 0.03;
  };

  const isCard = (img, host) => {
    if (CARD_SIZES[host]?.includes(`${img.naturalWidth}x${img.naturalHeight}`)) return true;
    try {
      return host === CALTRANS_HOST && img.src.startsWith("blob:") && isCaltransCard(img);
    } catch {
      return false; // can't tell: show the picture
    }
  };

  const preload = (src) => new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error("no answer")), IMAGE_TIMEOUT_MS);
    img.referrerPolicy = "no-referrer";
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); reject(new Error("not an image")); };
    img.src = src;
  });

  // Resolves to { src, at, down }: at is when the file was written (ms), or null
  // when the host doesn't say. Rejects if there is no picture.
  const getPicture = async (url) => {
    const host = new URL(url, location.href).host;
    let response = null;
    if (READABLE.has(host)) {
      try {
        response = await fetch(readableUrl(url, host), {
          referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout ? AbortSignal.timeout(IMAGE_TIMEOUT_MS) : undefined
        });
      } catch {
        // No permission header, or no network: try a plain image.
      }
    }
    if (!response) return { src: url, at: null, down: isCard(await preload(url), host) };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const at = Date.parse(response.headers.get("Last-Modified") || "") || null;
    const src = URL.createObjectURL(await response.blob());
    try {
      return { src, at, down: isCard(await preload(src), host) };
    } catch (err) {
      URL.revokeObjectURL(src);
      throw err;
    }
  };

  const dropPicture = (h) => {
    if (h.src?.startsWith("blob:")) URL.revokeObjectURL(h.src);
    h.src = "";
  };

  const ageText = (ms) => {
    const min = Math.floor(ms / 60000);
    if (min < 120) return `${min} min`;
    return min < 48 * 60 ? `${Math.floor(min / 60)} hours` : `${Math.floor(min / 1440)} days`;
  };

  // "Image", never "verified live": a frozen camera can keep writing new files.
  const renderCamera = (h) => {
    const age = h.src && h.at ? Date.now() - h.at : 0;
    const aged = age > AGED_MS;
    h.card.classList.toggle("down", h.down);
    h.card.classList.toggle("noPicture", h.failed && !h.src);
    h.card.classList.toggle("stale", h.failed && !h.down);
    h.card.classList.toggle("old", age > OLD_MS);
    h.meta.classList.toggle("warn", aged && !h.down);
    setMeta(h, h.down ? "Camera down"
      : [aged ? `Image ${ageText(age)} old` : "", h.failed ? (h.src ? "New image not loading" : "Image not loading") : ""]
        .filter(Boolean).join(" \u00B7 "));
  };

  // The new picture is swapped in only when it has loaded, so cards don't flash or jump.
  const loadCamera = async (h) => {
    if (h.busy || !h.near || h.tried === h.url) return;
    const url = h.url;
    h.busy = true;
    h.tried = url;
    try {
      const pic = await getPicture(url);
      dropPicture(h);
      Object.assign(h, { src: pic.src, at: pic.at, down: pic.down, failed: false });
      if (h.down) {
        h.img.removeAttribute("src");
        dropPicture(h);
      } else {
        h.img.src = h.src;
      }
      if (h.gone) dropPicture(h);
    } catch {
      h.failed = true; // keep what is on the card
    }
    h.busy = false;
    h.checked = true;
    renderCamera(h);
    renderCamCount();
    loadCamera(h); // a refresh may have come due meanwhile
  };

  const byCard = new WeakMap(); // card element -> handle
  const watcher = "IntersectionObserver" in window
    ? new IntersectionObserver((entries) => entries.forEach((e) => {
      const h = byCard.get(e.target);
      h.near = e.isIntersecting;
      loadCamera(h);
    }), { rootMargin: `${NEAR_PX}px 0px` })
    : null;

  // "11 traffic cameras (5 down now)". Cameras far from the screen are not
  // checked yet, so until all are, the number down is a minimum.
  const renderCamCount = () => {
    const cams = [...cards.values()].filter((h) => h.kind === "camera");
    const down = cams.filter((h) => h.down).length;
    setCount(els.camCount, cams.length, "traffic camera");
    if (els.camCount && down) {
      els.camCount.append(` (${cams.every((h) => h.checked) ? "" : "at least "}${down} down now)`);
    }
  };

  const updateCamera = (h, item, token) => {
    h.url = withCacheBuster(item.image, token);
    h.title.textContent = item.title;
    h.img.alt = `${item.title}, ${SEG.route} traffic camera`;
    h.link.href = h.url;
    h.link.setAttribute("aria-label", `Open full image: ${item.title}`);
    dirBadge(h.badge, item);
    renderCamera(h); // the age moves on even if no new image loads
    loadCamera(h);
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
      img.loading = "lazy";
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
      if (seen.has(id)) continue;
      const h = cards.get(id);
      if (h.kind === "camera") {
        watcher?.unobserve(h.card);
        h.near = false;
        h.gone = true;
        dropPicture(h);
      }
      cards.delete(id);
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

      setCount(els.cmsCount, signs.length, "message sign");
      renderChainTile(chains, errors);
      renderUpdated(errors, cams.length + signs.length + chains.length > 0);
      renderErrors(errors);

      render(buildRows(cams, signs, chains), Date.now());
      renderCamCount();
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

  // ------------------------------------------------------- summit forecast
  //
  // National Weather Service hourly forecast and warnings for the forecast
  // point in passes/<slug>.json ("summit", "nws"). It is independent of the
  // camera/sign/chain load above, and the two parts are independent of each
  // other: a warning shows without a forecast, and a forecast without warnings.

  const WX = {
    box: $("summitWx"),
    refreshMs: 5 * 60 * 1000, // warnings: a snow squall can be over in half an hour
    forecastMs: 15 * 60 * 1000,
    maxAgeMs: 6 * 60 * 60 * 1000, // drop a forecast that couldn't be refreshed for this long
    hours: 12, // the current hour and the next 11
    phoneHours: 6, // of the next hours, how many a phone shows (corridor.css hides the rest)
    strongGust: 40, // mph, highlighted from here on
    // Warnings that matter on the road; advisories and watches are left out.
    events: ["Snow Squall Warning", "Blizzard Warning", "Ice Storm Warning", "Winter Storm Warning", "High Wind Warning"],
    timer: 0,
    last: 0,
    periods: [],
    periodsAt: 0,
    grid: {},
    alerts: [],
    alertsOk: true
  };

  const SVG_NS = "http://www.w3.org/2000/svg";

  const skyIcon = (name) => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "sky");
    svg.setAttribute("viewBox", "0 0 32 32");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#sky-${name}`);
    svg.appendChild(use);
    return svg;
  };

  const skyName = (text, day) => {
    const t = String(text || "").toLowerCase();
    if (/thunder/.test(t)) return "thunder";
    if (/snow|flurr|blizzard/.test(t)) return "snow";
    if (/sleet|freezing|wintry|ice pellets/.test(t)) return "sleet";
    if (/rain|shower|drizzle/.test(t)) return "rain";
    if (/fog|haze|smoke|mist/.test(t)) return "fog";
    if (/windy|breezy|blustery/.test(t) && !/cloud|sun|clear/.test(t)) return "wind";
    if (/mostly cloudy|overcast|^cloudy/.test(t)) return "cloudy";
    if (/partly|mostly sunny|mostly clear|a few clouds/.test(t)) return day ? "partly-day" : "partly-night";
    return day ? "clear-day" : "clear-night";
  };

  // The NWS gives times in the forecast point's own zone ("2026-12-21T07:00:00-08:00").
  // Read the clock from the text, so the page shows summit time whatever the viewer's zone.
  const localParts = (iso) => {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(iso || "");
    return m ? { date: m[1], hour: +m[2], minute: +m[3] } : null;
  };
  const clock12 = (parts, short) => {
    const h = parts.hour % 12 || 12;
    const ap = parts.hour < 12 ? "a" : "p";
    if (short) return `${h}${ap}`;
    return `${h}${parts.minute ? `:${String(parts.minute).padStart(2, "0")}` : ""} ${ap === "a" ? "AM" : "PM"}`;
  };
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const DAY_MS = 24 * 60 * 60 * 1000;
  // YYYY-MM-DD at the summit now, using the UTC offset written in an NWS time.
  const dateThere = (iso, ms) => {
    const m = /([+-])(\d{2}):(\d{2})$/.exec(iso);
    const offset = m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) * 60 * 1000 : 0;
    return new Date(ms + offset).toISOString().slice(0, 10);
  };
  // " until 7 PM", " until Tue 9 AM"; midnight belongs to the night before it,
  // so 00:00 on Tuesday reads " until midnight Mon night" (or "tonight").
  const untilText = (iso) => {
    const p = localParts(iso);
    if (!p) return "";
    const midnight = !p.hour && !p.minute;
    const today = dateThere(iso, Date.now());
    const date = midnight ? dateThere(iso, Date.parse(iso) - DAY_MS) : p.date;
    const day = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
    if (midnight) return ` until midnight ${date === today ? "tonight" : `${day} night`}`;
    return ` until ${date === today ? "" : `${day} `}${clock12(p)}`;
  };

  // The grid data behind the forecast (gusts, feels-like, snowfall, visibility) comes as
  // {validTime: "2026-12-26T18:00:00+00:00/PT6H", value} blocks, in metric units.
  const gridBlocks = (name) => (WX.grid[name]?.values || []).map(({ validTime, value }) => {
    const [from, length] = String(validTime).split("/");
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(length || "");
    const start = Date.parse(from);
    if (!m || !Number.isFinite(start) || !Number.isFinite(value)) return null;
    return { start, end: start + ((+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 60 * 1000, value };
  }).filter(Boolean);
  const gridAt = (blocks, ms) => {
    const hit = blocks.find((b) => b.start <= ms && ms < b.end);
    return hit ? hit.value : null;
  };
  const converted = (value, fn) => (value === null ? null : fn(value));

  // Hours from the current one on. Values the feed leaves out stay null and are not drawn.
  const readHours = (periods) => {
    const now = Date.now();
    const gusts = gridBlocks("windGust");
    const feels = gridBlocks("apparentTemperature");
    return (periods || [])
      .filter((p) => Date.parse(p.endTime) > now)
      .slice(0, WX.hours)
      .map((p) => {
        const parts = localParts(p.startTime);
        if (!parts || !Number.isFinite(p.temperature)) return null;
        const pop = p.probabilityOfPrecipitation?.value;
        const start = Date.parse(p.startTime);
        return {
          parts,
          start,
          end: Date.parse(p.endTime),
          endParts: localParts(p.endTime),
          gust: converted(gridAt(gusts, start), (v) => Math.round(v * 0.621371)),
          feels: converted(gridAt(feels, start), (v) => Math.round(v * 1.8 + 32)),
          temp: Math.round(p.temperature),
          pop: Number.isFinite(pop) ? Math.round(pop) : null,
          text: p.shortForecast || "",
          sky: skyName(p.shortForecast, p.isDaytime !== false),
          wind: [p.windDirection, p.windSpeed].filter(Boolean).join(" ")
        };
      })
      .filter(Boolean);
  };

  const alertEnd = (a) => a.ends || a.expires || "";

  // One line per kind of warning, in WX.events order (most sudden first), each
  // with its latest end time.
  const readWarnings = (alerts) => WX.events.map((event) => {
    const hits = alerts.filter((a) => a.event === event && (a.status || "Actual") === "Actual");
    if (!hits.length) return "";
    hits.sort((a, b) => (Date.parse(alertEnd(b)) || 0) - (Date.parse(alertEnd(a)) || 0));
    return `${event}${untilText(alertEnd(hits[0]))}`;
  }).filter(Boolean);

  const WET = { snow: "Snow", rain: "Rain", sleet: "Wintry mix", thunder: "Thunderstorms" };

  // When snow or rain stops or starts. "Chance", "isolated" and "scattered" hours are
  // not promised as snow or rain; they are named as a chance when there is nothing surer.
  const wetFact = (hours) => {
    const sure = (h) => WET[h.sky] && !/chance|isolated|scattered/i.test(h.text);
    const last = hours[hours.length - 1];
    const now = hours[0];
    if (sure(now)) {
      const stop = hours.find((h) => h.sky !== now.sky || !sure(h));
      return [`${WET[now.sky]} ${stop ? "until" : "past"}`, clock12(stop ? stop.parts : last.endParts)];
    }
    const next = hours.find(sure);
    if (next) return [`${WET[next.sky]} from`, clock12(next.parts)];
    const maybe = hours.find((h) => WET[h.sky]);
    if (!maybe) return ["Dry until", clock12(last.endParts)];
    return [`Chance of ${WET[maybe.sky].toLowerCase()}`, maybe === now ? "now" : `from ${clock12(maybe.parts)}`];
  };

  // Snowfall from now to the end of the last hour. Blocks are up to 6 hours long, so a
  // block that is only partly inside counts by its share. No total if any time is missing.
  const snowFact = (hours) => {
    const from = Date.now();
    const last = hours[hours.length - 1];
    let mm = 0;
    let covered = 0;
    for (const b of gridBlocks("snowfallAmount")) {
      const inside = Math.min(b.end, last.end) - Math.max(b.start, from);
      if (inside <= 0) continue;
      covered += inside;
      mm += b.value * inside / (b.end - b.start);
    }
    const inches = mm / 25.4;
    if (covered < last.end - from - 60 * 1000 || inches < 0.1) return null;
    return ["New snow", `${inches < 1 ? "under 1" : `about ${Math.round(inches)}`} in by ${clock12(last.endParts)}`];
  };

  const gustFact = (hours) => {
    const known = hours.filter((h) => h.gust !== null);
    if (!known.length) return null;
    const top = known.reduce((a, b) => (b.gust > a.gust ? b : a));
    return ["Top gust", `${top.gust} mph ${top === hours[0] ? "now" : `at ${clock12(top.parts)}`}`];
  };

  // Many NWS offices leave visibility out.
  const visibilityFact = (hours) => {
    const m = gridAt(gridBlocks("visibility"), hours[0].start);
    if (m === null) return null;
    const mi = m / 1609.344;
    const quarters = Math.round(mi * 4);
    const text = mi < 0.2 ? "under \u00BC"
      : quarters < 4 ? ["", "\u00BC", "\u00BD", "\u00BE"][quarters]
      : mi < 3 ? String(Math.round(mi * 2) / 2)
      : String(Math.round(mi));
    return ["Visibility", `${text} mi`];
  };

  const nowPanel = (h) => {
    const now = el("div", "wxNow");
    now.appendChild(el("small", "", "Summit now \u00B7 forecast"));
    const row = el("div", "wxNowRow");
    row.append(skyIcon(h.sky), el("span", "big", `${h.temp}\u00B0`));
    const text = el("div", "wxText");
    if (h.text) text.appendChild(el("b", "", h.text));
    if (h.feels !== null) text.appendChild(el("span", "", `Feels ${h.feels}\u00B0`));
    if (h.wind) text.appendChild(el("span", "", `Wind ${h.wind}`));
    if (h.gust !== null) text.appendChild(el("span", "", `Gusts ${h.gust} mph`));
    row.appendChild(text);
    now.appendChild(row);
    return now;
  };

  // The next hours: a row of blocks, one per run of hours with the same forecast, above
  // one column of numbers per hour.
  const hourGrid = (hours) => {
    const grid = el("div", "wxHours");
    grid.style.setProperty("--hours", hours.length);
    grid.style.setProperty("--hours-phone", Math.min(hours.length, WX.phoneHours));
    const anyPop = hours.some((h) => h.pop !== null);
    const anyGust = hours.some((h) => h.gust !== null);

    grid.appendChild(el("div", "wxCorner"));
    for (let i = 0, n; i < hours.length; i += n) {
      const h = hours[i];
      n = 1;
      while (hours[i + n] && hours[i + n].text === h.text && hours[i + n].sky === h.sky) n += 1;
      const onPhone = Math.max(0, Math.min(n, WX.phoneHours - i));
      const block = el("div", ["wxBlock", WET[h.sky] && "wet", n < 2 && "one",
        !onPhone && "offPhone", onPhone < 2 && "onePhone"].filter(Boolean).join(" "));
      block.style.setProperty("--span", n);
      block.style.setProperty("--span-phone", onPhone || 1);
      block.setAttribute("role", "img");
      block.setAttribute("aria-label", `${h.text} from ${clock12(h.parts)}`);
      block.title = h.text;
      block.append(skyIcon(h.sky), el("b", "", h.text));
      grid.appendChild(block);
    }

    const names = el("div", "wxRows");
    if (anyPop) names.appendChild(el("span", "", "Precip"));
    if (anyGust) names.appendChild(el("span", "", "Gust mph"));
    grid.appendChild(names);
    hours.forEach((h, i) => {
      const cell = el("div", `wxH${i < WX.phoneHours ? "" : " offPhone"}`);
      cell.append(el("span", "", clock12(h.parts, true)), el("b", "", `${h.temp}\u00B0`));
      if (anyPop) cell.appendChild(el("span", "", h.pop === null ? "\u2013" : `${h.pop}%`));
      if (anyGust) cell.appendChild(el("span", h.gust >= WX.strongGust ? "strong" : "", h.gust === null ? "\u2013" : String(h.gust)));
      grid.appendChild(cell);
    });
    return grid;
  };

  const forecastStrip = (hours, src) => {
    const strip = el("div", "wxStrip");
    const main = el("div", "wxMain");
    const facts = el("div", "wxFacts");
    for (const fact of [wetFact(hours), snowFact(hours), gustFact(hours), visibilityFact(hours)]) {
      if (!fact) continue;
      const item = el("span", "", `${fact[0]} `);
      item.appendChild(el("b", "", fact[1]));
      facts.appendChild(item);
    }
    main.appendChild(facts);
    if (hours.length > 1) main.appendChild(hourGrid(hours.slice(1)));
    main.appendChild(src);
    strip.append(nowPanel(hours[0]), main);
    return strip;
  };

  const renderWeather = (hours, warnings) => {
    const { lat, lon } = WX.box.dataset;
    const link = `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}`;
    const shown = [];

    for (const warning of warnings) {
      const bar = el("div", "wxWarn");
      bar.setAttribute("role", "status");
      bar.appendChild(el("span", "", `\u26A0 ${warning}`));
      bar.appendChild(outLink("Details", link));
      shown.push(bar);
    }

    const src = el("p", "wxSrc", hours.length ? "" : "National Weather Service \u00B7 the hourly forecast isn't loading \u00B7 ");
    if (hours.length) {
      const gusts = hours.some((h) => h.gust !== null) ? "last row: gusts, mph \u00B7 " : "";
      const agency = el("abbr", "", "NWS");
      agency.title = "National Weather Service";
      src.append(el("span", "wxLegend", `% is chance of precipitation \u00B7 ${gusts}`), agency, " \u00B7 ");
    }
    if (!WX.alertsOk) src.append("Weather warnings aren't loading \u00B7 ");
    src.appendChild(outLink("Full forecast", link));
    shown.push(hours.length ? forecastStrip(hours, src) : src);

    WX.box.replaceChildren(...shown);
    WX.box.classList.toggle("hidden", !hours.length && !warnings.length);
  };

  async function loadWeather() {
    if (!WX.box) return;
    WX.last = Date.now();
    clearTimeout(WX.timer);
    const { lat, lon, wfo, x, y } = WX.box.dataset;
    const point = `${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;
    try {
      const wantForecast = Date.now() - WX.periodsAt > WX.forecastMs - 1000;
      const grid = `https://api.weather.gov/gridpoints/${wfo}/${x},${y}`;
      const [fc, al, gd] = await Promise.allSettled([
        wantForecast ? getJson(`${grid}/forecast/hourly`) : null,
        getJson(`https://api.weather.gov/alerts/active?point=${point}`),
        wantForecast ? getJson(grid) : null // extras only: the forecast shows without it
      ]);
      const periods = fc.status === "fulfilled" && fc.value?.properties?.periods;
      if (Array.isArray(periods)) {
        WX.periods = periods;
        WX.periodsAt = Date.now();
      }
      if (gd.status === "fulfilled" && gd.value?.properties) WX.grid = gd.value.properties;
      if (al.status === "fulfilled" && Array.isArray(al.value?.features)) {
        WX.alerts = al.value.features.map((f) => f.properties || {});
        WX.alertsOk = true;
      } else {
        WX.alertsOk = false;
        // Keep the last known warnings until they run out.
        WX.alerts = WX.alerts.filter((a) => !(Date.parse(alertEnd(a)) <= Date.now()));
      }
      const fresh = Date.now() - WX.periodsAt < WX.maxAgeMs;
      renderWeather(fresh ? readHours(WX.periods) : [], readWarnings(WX.alerts));
    } catch {
      /* never let weather affect the rest of the page */
    } finally {
      if (document.visibilityState === "visible") WX.timer = setTimeout(loadWeather, WX.refreshMs);
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") clearTimeout(WX.timer);
    else if (Date.now() - WX.last > WX.refreshMs) loadWeather();
    else {
      clearTimeout(WX.timer);
      WX.timer = setTimeout(loadWeather, WX.refreshMs - (Date.now() - WX.last));
    }
  });

  loadWeather();
  load();
})();
