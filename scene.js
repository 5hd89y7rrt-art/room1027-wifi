/* 3D Wi-Fi 覆盖场景
 * 数据：由天线方向图 + 对数距离模型生成的示意值（不是实测）。
 * 换成实测数据时，只要替换 computeRSSI() 或传入实测点即可。
 */
(function () {
  "use strict";

  // ---------------------------------------------------------------- 常量
  const MM = 1000.0;                       // mm -> m
  // 公网静态托管（GitHub Pages）没有测量服务：隐藏「打开测量网站」入口。
  const STATIC_HOST = /\.github\.io$/.test(location.hostname) &&
    !new URLSearchParams(location.search).get("api");
  if (STATIC_HOST) {
    const tm = document.getElementById("topMeasure");
    if (tm) tm.style.display = "none";
  }
  // 距离图表页：file:// 打开时在上一级 analysis/，http 和 GitHub Pages 在根下 analysis/。
  (function fixAnalysisLink() {
    const a = document.getElementById("topAnalysis");
    if (!a) return;
    if (location.protocol === "file:") a.href = "../analysis/信号与距离.html";
  })();
  const ROOM = PLAN.room;                  // [x0,y0,x1,y1] 图纸 mm
  const CEIL = PLAN.ceiling / MM;          // 2.77 m
  const SLAB = 0.18;                       // 楼板厚
  const FH = CEIL + SLAB;                  // 层高
  const AP = { x: 317800, y: -74600, z: 1.0, floor: 2 };   // 路由器摆在 2F
  const CX = (ROOM[0] + ROOM[2]) / 2;
  const CY = (ROOM[1] + ROOM[3]) / 2;

  // ---------------------------------------------------------------- 1F 北侧镜像房间
  // 和 1F 共用入户门，门对门，中间空 2.6 m；房间本身是 1F 的南北镜像。
  // 只加到 1F，2F 仍保持原来的单房间。
  const MIRROR_GAP = 2.6;                  // m
  const NORTH_OUTER = -74026;              // 1F 北墙外皮（mm）
  const MIRROR_AXIS_Y = NORTH_OUTER + (MIRROR_GAP * MM) / 2;

  function mirrorY(y) { return 2 * MIRROR_AXIS_Y - y; }
  function mirrorRect(r) {
    const y0 = mirrorY(r[1]), y1 = mirrorY(r[3]);
    return [r[0], Math.min(y0, y1), r[2], Math.max(y0, y1)];
  }
  function mirrorWall(w) {
    const r = mirrorRect(w.r);
    const alongX = (r[2] - r[0]) >= (r[3] - r[1]);
    const openings = (w.openings || []).map((o) => {
      if (alongX) return { ...o };
      const a0 = mirrorY(o.a0), a1 = mirrorY(o.a1);
      return { ...o, a0: Math.min(a0, a1), a1: Math.max(a0, a1) };
    });
    return { r, openings };
  }
  const MIRROR_PLAN = {
    ...PLAN,
    room: mirrorRect(PLAN.room),
    main: mirrorRect(PLAN.main),
    balcony: mirrorRect(PLAN.balcony),
    pier: mirrorRect(PLAN.pier),
    origin: [PLAN.origin[0], mirrorY(PLAN.origin[1])],
    walls: PLAN.walls.map(mirrorWall),
    glass: {
      // 门保留「y0 = 北、y1 = 南」的语义，buildGlass 里的门扇逻辑才不用改。
      door: {
        ...PLAN.glass.door,
        y0: mirrorY(PLAN.glass.door.y1),
        y1: mirrorY(PLAN.glass.door.y0),
      },
      window: (() => {
        const y0 = mirrorY(PLAN.glass.window.y0), y1 = mirrorY(PLAN.glass.window.y1);
        return { ...PLAN.glass.window, y0: Math.min(y0, y1), y1: Math.max(y0, y1) };
      })(),
      corner: (() => {
        const y0 = mirrorY(PLAN.glass.corner.y0), y1 = mirrorY(PLAN.glass.corner.y1);
        return { ...PLAN.glass.corner, y0: Math.min(y0, y1), y1: Math.max(y0, y1) };
      })(),
    },
    entryDoor: { ...PLAN.entryDoor, y: mirrorY(PLAN.entryDoor.y) },
  };

  const P0 = { "2.4G": -38, "5G": -46 };   // 1 m 处参考功率
  const NP = { "2.4G": 3.0, "5G": 3.4 };   // 路径损耗指数
  const SLAB_LOSS = { "2.4G": 16, "5G": 22 };  // 单层混凝土楼板衰减
  const GLASS_LOSS = { "2.4G": 2.5, "5G": 3.5 };  // 穿过推拉门玻璃的额外衰减
  const VMIN = -92, VMAX = -32;

  // 三个因变量：RSSI / SNR / TCP。热力图、信号柱、色标和统计都跟着切换。
  const METRICS = {
    rssi: { field: "rssi", label: "RSSI", unit: "dBm", deltaUnit: "dB",
            min: VMIN, max: VMAX, ticks: [-85, -75, -65, -55, -40], digits: 1 },
    snr:  { field: "snr",  label: "SNR",  unit: "dB",  deltaUnit: "dB",
            min: 0, max: 60, ticks: [0, 15, 30, 45, 60], digits: 1 },
    tcp:  { field: "mbps", label: "TCP",  unit: "Mbps", deltaUnit: "Mbps",
            min: 0, max: 40, ticks: [0, 10, 20, 30, 40], digits: 1 },
  };
  const NOISE_FLOOR = -92;   // 模型 SNR = RSSI - 噪声底

  // 六个朝向 = 两根天线在 V / 45° / H 三档中的两两组合。
  // 定义在 survey_plan.js，测量页和 3D 页共用同一份 ID。
  const PLANCFG = window.SURVEY_PLAN || {};
  const COND_DEFS = (Array.isArray(PLANCFG.conds) && PLANCFG.conds.length)
    ? PLANCFG.conds
    : [{ id: "VV", axes: [[0, 1, 0]] }];
  const COND_IDS = COND_DEFS.map((c) => c.id);
  // 天线轴向（世界坐标，y 向上）；两根天线取较强的一根。
  const AXES = {};
  COND_DEFS.forEach((c) => { AXES[c.id] = c.axes; });

  const state = {
    band: "2.4G",
    metric: "rssi",
    cond: COND_IDS[0],
    floor: "both",
    room: "main",
    bars: true,
    floorHeat: true,
    walls: true,
    spin: true,
    demo: false,
    labels: true,
  };

  // 坐标：图纸 (x,y) mm -> 世界 (X, y, Z) m
  const px = (x) => (x - CX) / MM;
  const pz = (y) => -(y - CY) / MM;

  // ---------------------------------------------------------------- 渲染器
  const view = document.getElementById("view");
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.NoToneMapping;
  view.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x0a0d14, 0.012);

  const labelGroup = new THREE.Group();
  scene.add(labelGroup);

  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 200);
  // 从北东侧看：1F 主房间和北侧镜像房间并排，中间 2.6 m 间隔和门对门关系看得清。
  camera.position.set(10, 10, -16);

  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.target.set(0, 1.2, -3);
  controls.minDistance = 3;
  controls.maxDistance = 70;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.55;

  // ---------------------------------------------------------------- 灯光
  scene.add(new THREE.HemisphereLight(0xbcd0ff, 0x0a0d14, 0.85));
  const key = new THREE.DirectionalLight(0xffffff, 1.15);
  key.position.set(6, 12, 7);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x6f8cff, 0.35);
  fill.position.set(-8, 5, -6);
  scene.add(fill);

  // ---------------------------------------------------------------- 地面网格
  const grid = new THREE.GridHelper(26, 52, 0x1c2433, 0x121822);
  grid.position.y = -0.02;
  grid.material.transparent = true;
  grid.material.opacity = 0.75;
  scene.add(grid);

  // ---------------------------------------------------------------- 墙体
  // 玻璃盒子式墙体：能看见内部信号柱，又保留房间轮廓
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0x9fb0c9, roughness: 0.9, metalness: 0.0,
    side: THREE.DoubleSide,
    transparent: true, opacity: 0.10, depthWrite: false,
  });
  const edgeMat = new THREE.LineBasicMaterial({
    color: 0x6f86a8, transparent: true, opacity: 0.42,
  });

  function addBox(group, xa, ya, xb, yc, h0, h1, mat, withEdges) {
    const x0 = Math.min(xa, xb), x1 = Math.max(xa, xb);
    const y0 = Math.min(ya, yc), y1 = Math.max(ya, yc);
    const yb = Math.min(h0, h1), yt = Math.max(h0, h1);
    const w = (x1 - x0) / MM, d = (y1 - y0) / MM, h = yt - yb;
    if (w <= 0.0005 || d <= 0.0005 || h <= 0.0005) return null;
    const g = new THREE.BoxGeometry(w, h, d);
    const m = new THREE.Mesh(g, mat);
    m.position.set(px((x0 + x1) / 2), yb + h / 2, pz((y0 + y1) / 2));
    group.add(m);
    if (withEdges) {
      const e = new THREE.LineSegments(new THREE.EdgesGeometry(g), edgeMat);
      e.position.copy(m.position);
      group.add(e);
    }
    return m;
  }

  // 一面墙按开口切成若干实体块（窗下墙 / 过梁 / 两侧墙垛）
  function buildWall(group, w) {
    const x0 = Math.min(w.r[0], w.r[2]), x1 = Math.max(w.r[0], w.r[2]);
    const y0 = Math.min(w.r[1], w.r[3]), y1 = Math.max(w.r[1], w.r[3]);
    const alongX = (x1 - x0) >= (y1 - y0);
    const a0 = alongX ? x0 : y0, a1 = alongX ? x1 : y1;
    const H = CEIL;

    const ops = (w.openings || []).map((o) => ({
      ...o,
      a0: Math.max(a0, Math.min(o.a0, o.a1)),
      a1: Math.min(a1, Math.max(o.a0, o.a1)),
    })).sort((p, q) => p.a0 - q.a0);

    const piece = (p, q, yb, yt) => {
      if (q - p < 1 || yt - yb < 0.001) return;
      if (alongX) addBox(group, p, y0, q, y1, yb, yt, wallMat, true);
      else addBox(group, x0, p, x1, q, yb, yt, wallMat, true);
    };

    let cur = a0;
    ops.forEach((o) => {
      const sill = Math.max(0, (o.sill || 0) / MM);        // 平面图里的 mm -> m
      const head = Math.min(H, o.head == null ? H : o.head / MM);
      if (o.a0 > cur) piece(cur, o.a0, 0, H);
      if (sill > 0) piece(o.a0, o.a1, 0, sill);      // 窗下墙
      if (head < H) piece(o.a0, o.a1, head, H);      // 门/窗过梁
      cur = Math.max(cur, o.a1);
    });
    if (cur < a1) piece(cur, a1, 0, H);
  }

  function buildWalls(baseY, plan = PLAN) {
    const g = new THREE.Group();
    plan.walls.forEach((w) => buildWall(g, w));
    g.position.y = baseY;
    return g;
  }

  const walls = new THREE.Group();
  walls.add(buildWalls(0));
  walls.add(buildWalls(FH));
  walls.add(buildWalls(0, MIRROR_PLAN));   // 1F 北侧隔壁
  walls.add(buildWalls(FH, MIRROR_PLAN));  // 2F 北侧隔壁（上下对齐）
  scene.add(walls);

  // ---------------------------------------------------------------- 玻璃：推拉门 + 阳台窗
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x9fd8ff, roughness: 0.08, metalness: 0.0,
    transparent: true, opacity: 0.18, depthWrite: false,
    side: THREE.DoubleSide,
  });
  const frameMat = new THREE.MeshStandardMaterial({
    color: 0x93a6c2, roughness: 0.45, metalness: 0.55,
  });

  function buildGlass(baseY, plan = PLAN) {
    const g = new THREE.Group();
    const D = plan.glass.door, W = plan.glass.window, C = plan.glass.corner;
    const Hd = D.h / MM;                      // 门高 m
    const ws = W.sill / MM, wh = W.head / MM; // 窗台 / 窗顶 m

    // 推拉门：两扇 880，各占 50 厚的轨道，完全落在门洞里
    const half = (D.x1 - D.x0) / 2;           // 50
    // 注意：图纸 y 向北增大。门洞北边是 D.y0，往南减 880 才是第二扇。
    // 两扇分两条轨道（x 方向各占 50），整体严格落在门洞内。
    const leaves = [
      [D.x0 + half, D.y0, D.y0 - D.leaf],
      [D.x0, D.y0 - D.leaf, D.y1],
    ];
    leaves.forEach(([x, p, q]) => {
      const lo = Math.min(p, q), hi = Math.max(p, q);
      const cx = x + half / 2;
      // 玻璃比框薄（12 mm），居中嵌在 50 mm 深的门扇里，避免和框互相穿插
      addBox(g, cx - 6, lo, cx + 6, hi, 0.02, Hd, glassMat, false);
      addBox(g, x, lo, x + half, lo + 40, 0, Hd, frameMat, false);    // 北竖梃
      addBox(g, x, hi - 40, x + half, hi, 0, Hd, frameMat, false);    // 南竖梃
      addBox(g, x, lo, x + half, hi, Hd - 0.06, Hd, frameMat, false); // 上框
      addBox(g, x, lo, x + half, hi, 0, 0.06, frameMat, false);       // 下框
    });

    // 阳台东窗：2200 长，玻璃居中在 270 厚窗墙里，南端留 690 墙
    const wx = (W.x0 + W.x1) / 2;
    addBox(g, wx - 30, W.y0, wx + 30, W.y1, ws, wh, glassMat, false);
    addBox(g, wx - 35, W.y0, wx + 35, W.y0 + 60, ws, wh, frameMat, false);
    addBox(g, wx - 35, W.y1 - 60, wx + 35, W.y1, ws, wh, frameMat, false);
    addBox(g, wx - 35, W.y0, wx + 35, W.y1, ws, ws + 0.06, frameMat, false);
    addBox(g, wx - 35, W.y0, wx + 35, W.y1, wh - 0.06, wh, frameMat, false);
    // 中挺：2200 分三扇，与照片里的窗框接近
    const span = W.y1 - W.y0;
    [W.y0 + span / 3, W.y0 + span * 2 / 3].forEach((m) => {
      addBox(g, wx - 30, m - 25, wx + 30, m + 25, ws, wh, frameMat, false);
    });

    // 东北转角玻璃：短边，和东窗连成 L 形
    const cy = (C.y0 + C.y1) / 2;
    addBox(g, C.x0, cy - 30, C.x1, cy + 30, ws, wh, glassMat, false);
    addBox(g, C.x0, cy - 30, C.x0 + 50, cy + 30, ws, wh, frameMat, false);
    addBox(g, C.x1 - 50, cy - 30, C.x1, cy + 30, ws, wh, frameMat, false);
    addBox(g, C.x0, cy - 30, C.x1, cy + 30, ws, ws + 0.06, frameMat, false);
    addBox(g, C.x0, cy - 30, C.x1, cy + 30, wh - 0.06, wh, frameMat, false);

    g.position.y = baseY;
    return g;
  }

  const glassGroup = new THREE.Group();
  glassGroup.add(buildGlass(0));
  glassGroup.add(buildGlass(FH));
  glassGroup.add(buildGlass(0, MIRROR_PLAN));   // 1F 北侧隔壁
  glassGroup.add(buildGlass(FH, MIRROR_PLAN));  // 2F 北侧隔壁
  scene.add(glassGroup);

  // ---------------------------------------------------------------- 楼板
  const slabMat = new THREE.MeshStandardMaterial({
    color: 0x2a3346, roughness: 0.85, metalness: 0.1,
    transparent: true, opacity: 0.42,
  });
  const roomW = (ROOM[2] - ROOM[0]) / MM, roomD = (ROOM[3] - ROOM[1]) / MM;
  const slab = new THREE.Mesh(new THREE.BoxGeometry(roomW + 0.4, SLAB, roomD + 0.4), slabMat);
  slab.position.set(0, CEIL + SLAB / 2, 0);
  scene.add(slab);

  // 北侧隔壁的楼板：既是 1F 隔壁的天花板，也是 2F 隔壁的地板（和主房间那块对齐）
  const MR0 = MIRROR_PLAN.room;
  const mW = (MR0[2] - MR0[0]) / MM, mD = (MR0[3] - MR0[1]) / MM;
  const mCz = pz((MR0[1] + MR0[3]) / 2);
  const slabM = new THREE.Mesh(new THREE.BoxGeometry(mW + 0.4, SLAB, mD + 0.4), slabMat);
  slabM.position.set(0, CEIL + SLAB / 2, mCz);
  scene.add(slabM);

  // 地板（1F）
  const floorMat = new THREE.MeshStandardMaterial({ color: 0x0e131c, roughness: 1 });
  const floor1 = new THREE.Mesh(new THREE.PlaneGeometry(roomW + 0.6, roomD + 0.6), floorMat);
  floor1.rotation.x = -Math.PI / 2;
  floor1.position.y = 0.001;
  scene.add(floor1);

  const floor2 = new THREE.Mesh(new THREE.PlaneGeometry(roomW + 0.6, roomD + 0.6), floorMat.clone());
  floor2.rotation.x = -Math.PI / 2;
  floor2.position.y = FH + 0.001;
  scene.add(floor2);

  // 1F 北侧镜像房间的地板；两个房间中间 2.6 m 保持空着，不铺地板。
  const MR = MIRROR_PLAN.room;
  const mrW = (MR[2] - MR[0]) / MM, mrD = (MR[3] - MR[1]) / MM;
  const floorMirror = new THREE.Mesh(new THREE.PlaneGeometry(mrW + 0.6, mrD + 0.6), floorMat.clone());
  floorMirror.rotation.x = -Math.PI / 2;
  floorMirror.position.set(px((MR[0] + MR[2]) / 2), 0.001, pz((MR[1] + MR[3]) / 2));
  scene.add(floorMirror);

  // 2F 隔壁的地板（1F 隔壁那块楼板的上面一层）
  const floorMirror2 = new THREE.Mesh(new THREE.PlaneGeometry(mrW + 0.6, mrD + 0.6), floorMat.clone());
  floorMirror2.rotation.x = -Math.PI / 2;
  floorMirror2.position.set(px((MR[0] + MR[2]) / 2), FH + 0.001, pz((MR[1] + MR[3]) / 2));
  scene.add(floorMirror2);

  // 两个房间之间 2.6 m 的尺寸线（只画线，不画墙/地板）；1F / 2F 各一条。
  (function addGapDimension() {
    const dimX = px(PLAN.main[0] + 255);
    const z0 = pz(NORTH_OUTER);                 // 主房间北墙外皮
    const z1 = pz(NORTH_OUTER + MIRROR_GAP * MM); // 隔壁南墙外皮
    const dimMat = new THREE.MeshBasicMaterial({ color: 0xffd166 });
    const arrowGeo = new THREE.ConeGeometry(0.035, 0.11, 8);
    [0, FH].forEach((baseY) => {
      const y = baseY + 0.08;
      const beam = new THREE.Mesh(
        new THREE.BoxGeometry(0.012, 0.012, Math.abs(z1 - z0)), dimMat);
      beam.position.set(dimX, y, (z0 + z1) / 2);
      scene.add(beam);
      // 两端横线
      [z0, z1].forEach((z) => {
        const tick = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.22, 0.012), dimMat);
        tick.position.set(dimX, y, z);
        scene.add(tick);
      });
      // 双箭头：南端朝北、北端朝南，箭头落在 2.6 m 区间内侧
      [{ z: z0, dir: -1 }, { z: z1, dir: 1 }].forEach(({ z, dir }) => {
        const cone = new THREE.Mesh(arrowGeo, dimMat);
        cone.position.set(dimX, y, z + dir * 0.055);
        cone.rotation.x = dir * Math.PI / 2;
        scene.add(cone);
      });
    });
  })();

  // ---------------------------------------------------------------- 采样点
  function computeRSSI(x, y, floor, cond, band) {
    const X = (x - AP.x) / MM, Z = -(y - AP.y) / MM;
    const Y = (floor - AP.floor) * FH + 1.1 - AP.z;
    const d = Math.max(Math.sqrt(X * X + Y * Y + Z * Z), 0.4);
    const nx = X / d, ny = Y / d, nz = Z / d;

    let amp = 0;
    (AXES[cond] || AXES[COND_IDS[0]]).forEach((a) => {
      const c = Math.abs(a[0] * nx + a[1] * ny + a[2] * nz);
      amp = Math.max(amp, Math.sqrt(Math.max(0, 1 - c * c)));
    });
    const gain = 20 * Math.log10(Math.max(amp, 0.05));   // 偶极子 sin 方向图

    let r = P0[band] - 10 * NP[band] * Math.log10(d) + gain;
    if (floor !== AP.floor) r -= SLAB_LOSS[band];
    if (inBalcony(x, y)) r -= GLASS_LOSS[band];   // 穿过阳台推拉门玻璃
    return Math.max(VMIN, Math.min(VMAX, r));
  }

  // 模型 SNR：RSSI 减去固定噪声底；模型 TCP：由 SNR 粗估，仅用于没有实测的格子。
  function computeSNR(x, y, floor, cond, band) {
    return Math.max(0, Math.min(60, computeRSSI(x, y, floor, cond, band) - NOISE_FLOOR));
  }
  function computeTCP(x, y, floor, cond, band) {
    const snr = computeSNR(x, y, floor, cond, band);
    return Math.max(2, Math.min(40, 2 + (snr - 5) * 0.76));
  }
  function modelMetric(x, y, floor, cond, band, metric) {
    if (metric === "snr") return computeSNR(x, y, floor, cond, band);
    if (metric === "tcp") return computeTCP(x, y, floor, cond, band);
    return computeRSSI(x, y, floor, cond, band);
  }

  // 采样范围：主房间 + 阳台（去掉阳台南端 1130 墙垛）
  const MAIN = PLAN.main, BAL = PLAN.balcony, PIER = PLAN.pier;
  function inMain(x, y) {
    return x > MAIN[0] && x < MAIN[2] && y > MAIN[1] && y < MAIN[3];
  }
  function inBalcony(x, y) {
    if (!(x > BAL[0] && x < BAL[2] && y > BAL[1] && y < BAL[3])) return false;
    return !(x < PIER[2] && y < PIER[3]);
  }

  const SPACING = 0.36;
  const nx = Math.max(4, Math.round(roomW / SPACING));
  const ny = Math.max(4, Math.round(roomD / SPACING));
  const points = [];
  [1, 2].forEach((floor) => {
    for (let j = 0; j <= ny; j++) {
      for (let i = 0; i <= nx; i++) {
        const x = ROOM[0] + (i / nx) * (ROOM[2] - ROOM[0]);
        const y = ROOM[1] + (j / ny) * (ROOM[3] - ROOM[1]);
        if (!inMain(x, y) && !inBalcony(x, y)) continue;
        points.push({
          x, y, floor, room: "main",
          X: px(x), Z: pz(y),
          baseY: (floor - 1) * FH,
        });
      }
    }
  });

  // 北侧隔壁的采样网格（1F / 2F 各一层）
  const MR2 = MIRROR_PLAN.room;
  const mrW2 = (MR2[2] - MR2[0]) / MM, mrD2 = (MR2[3] - MR2[1]) / MM;
  const mnx = Math.max(4, Math.round(mrW2 / SPACING));
  const mny = Math.max(4, Math.round(mrD2 / SPACING));
  const MMAIN2 = MIRROR_PLAN.main, MBAL2 = MIRROR_PLAN.balcony;
  function inMirrorMain(x, y) {
    return x > MMAIN2[0] && x < MMAIN2[2] && y > MMAIN2[1] && y < MMAIN2[3];
  }
  function inMirrorBalcony(x, y) {
    return x > MBAL2[0] && x < MBAL2[2] && y > MBAL2[1] && y < MBAL2[3];
  }
  [1, 2].forEach((floor) => {
    for (let j = 0; j <= mny; j++) {
      for (let i = 0; i <= mnx; i++) {
        const x = MR2[0] + (i / mnx) * (MR2[2] - MR2[0]);
        const y = MR2[1] + (j / mny) * (MR2[3] - MR2[1]);
        if (!inMirrorMain(x, y) && !inMirrorBalcony(x, y)) continue;
        points.push({
          x, y, floor, room: "mirror",
          X: px(x), Z: pz(y),
          baseY: (floor - 1) * FH,
        });
      }
    }
  });

  // ---------------------------------------------------------------- 颜色
  const STOPS = [
    [0.00, [0.80, 0.10, 0.16]],
    [0.28, [0.93, 0.32, 0.18]],
    [0.48, [0.95, 0.62, 0.22]],
    [0.64, [0.95, 0.87, 0.33]],
    [0.82, [0.34, 0.80, 0.46]],
    [1.00, [0.10, 0.72, 0.38]],
  ];
  function lerp(a, b, t) { return a + (b - a) * t; }
  function metricCfg(metric) { return METRICS[metric] || METRICS.rssi; }
  function normMetric(v, metric) {
    const c = metricCfg(metric);
    return Math.max(0, Math.min(1, (v - c.min) / (c.max - c.min)));
  }
  function colorSRGB(v, metric) {
    const t = normMetric(v, metric);
    let i = 0;
    while (i < STOPS.length - 2 && t > STOPS[i + 1][0]) i++;
    const [t0, c0] = STOPS[i], [t1, c1] = STOPS[i + 1];
    const k = (t - t0) / (t1 - t0 || 1);
    return new THREE.Color(
      lerp(c0[0], c1[0], k), lerp(c0[1], c1[1], k), lerp(c0[2], c1[2], k));
  }
  function colorFor(v, metric) {
    return colorSRGB(v, metric).convertSRGBToLinear();
  }

  // ---------------------------------------------------------------- 信号柱
  const geo = new THREE.CylinderGeometry(0.115, 0.115, 1, 6, 1);
  geo.translate(0, 0.5, 0);                       // 底面在 y=0
  const barMat = new THREE.MeshLambertMaterial();
  const bars = new THREE.InstancedMesh(geo, barMat, points.length);
  bars.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  bars.castShadow = false;
  scene.add(bars);

  const curH = new Float32Array(points.length);
  const tgtH = new Float32Array(points.length);
  const visible = new Uint8Array(points.length);
  const vals = new Float32Array(points.length);
  const mtx = new THREE.Matrix4();

  function heightFor(v, metric) {
    return 0.06 + 1.05 * normMetric(v, metric);
  }

  // ---------------------------------------------------------------- 实测数据（可选）
  // data/measurements.js 里有 window.MEASUREMENTS 时优先用实测值做 IDW 插值，
  // 没有数据（或某个条件不足 3 点）时自动退回模型预测。
  const MEAS = Array.isArray(window.MEASUREMENTS) ? window.MEASUREMENTS : [];
  const measIndex = new Map();
  MEAS.forEach((m) => {
    const k = m.cond + "|" + m.band + "|" + m.floor + "|" + (m.room || "main");
    if (!measIndex.has(k)) measIndex.set(k, []);
    measIndex.get(k).push(m);
  });

  function measuredMetric(x, y, floor, cond, band, metric, room) {
    const list = measIndex.get(cond + "|" + band + "|" + floor + "|" + (room || "main"));
    if (!list) return null;
    const field = metricCfg(metric).field;
    let ws = 0, vs = 0, used = 0;
    for (let i = 0; i < list.length; i++) {
      const v = list[i][field];
      if (v == null) continue;
      const dx = (x - list[i].x) / MM, dy = (y - list[i].y) / MM;
      const d2 = dx * dx + dy * dy;
      if (d2 < 0.0025) return v;               // 5 cm 内直接取实测值
      const w = 1 / (d2 + 0.01);
      ws += w; vs += w * v; used += 1;
    }
    if (used < 3) return null;                  // 少于 3 点不插值，退回模型
    return vs / ws;
  }

  function refresh(animate = true) {
    const metric = state.metric;
    const cfg = metricCfg(metric);
    let n = 0, s1 = 0, c1 = 0, s2 = 0, c2 = 0;
    points.forEach((p, i) => {
      const meas = measuredMetric(p.x, p.y, p.floor, state.cond, state.band, metric, p.room);
      const r = meas != null ? meas : modelMetric(p.x, p.y, p.floor, state.cond, state.band, metric);
      vals[i] = r;
      const show = state.bars &&
        (state.floor === "both" || String(p.floor) === state.floor);
      visible[i] = show ? 1 : 0;
      tgtH[i] = show ? heightFor(r, metric) : 0.001;
      if (!animate) curH[i] = tgtH[i];
      bars.setColorAt(i, colorFor(r, metric));
      if (p.floor === 1) { s1 += r; c1++; } else { s2 += r; c2++; }
      n++;
    });
    bars.instanceColor.needsUpdate = true;

    const m1 = s1 / c1, m2 = s2 / c2;
    document.getElementById("stPoints").textContent = n;
    document.getElementById("st1").textContent = m1.toFixed(cfg.digits) + " " + cfg.unit;
    document.getElementById("st2").textContent = m2.toFixed(cfg.digits) + " " + cfg.unit;
    document.getElementById("stDrop").textContent = Math.abs(m2 - m1).toFixed(cfg.digits) + " " + cfg.deltaUnit;

    updateLegend();
    updateHeat();
  }

  function updateLegend() {
    const cfg = metricCfg(state.metric);
    const title = document.getElementById("lgTitle");
    if (title) title.textContent = cfg.label + " · " + cfg.unit;
    const ticks = document.getElementById("lgTicks");
    if (ticks) {
      ticks.innerHTML = cfg.ticks.map((v) =>
        "<span>" + (v < 0 ? "−" + Math.abs(v) : v) + "</span>").join("");
    }
  }

  // ---------------------------------------------------------------- 地面热力纹理
  const heatTex = { 1: null, 2: null };
  const heatMesh = { 1: null, 2: null };
  const HW = 384, HH = Math.round(HW * roomD / roomW);

  function makeHeatTexture(floor, bounds = ROOM, filter = (p) => p.floor === floor) {
    const [bx0, by0, bx1, by1] = bounds;
    const cv = document.createElement("canvas");
    cv.width = HW; cv.height = HH;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(HW, HH);
    const ids = [];
    for (let i = 0; i < points.length; i++) if (filter(points[i])) ids.push(i);

    for (let j = 0; j < HH; j++) {
      const y = by1 - (j + 0.5) / HH * (by1 - by0);
      for (let i = 0; i < HW; i++) {
        const x = bx0 + (i + 0.5) / HW * (bx1 - bx0);
        let wsum = 0, vsum = 0;
        for (let k = 0; k < ids.length; k++) {
          const q = points[ids[k]];
          const dx = x - q.x, dy = y - q.y;
          const d2 = dx * dx + dy * dy + 1;
          const w = 1 / (d2 * d2);
          wsum += w; vsum += w * vals[ids[k]];
        }
        const r = vsum / wsum;
        const col = colorSRGB(r, state.metric);
        const o = (j * HW + i) * 4;
        img.data[o] = col.r * 255;
        img.data[o + 1] = col.g * 255;
        img.data[o + 2] = col.b * 255;
        img.data[o + 3] = 235;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(cv);
    tex.encoding = THREE.sRGBEncoding;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  function makeMirrorHeatTexture(floor) {
    return makeHeatTexture(floor, MIRROR_PLAN.room,
      (p) => p.floor === floor && p.room === "mirror");
  }

  const heatCache = new Map();
  const heatMeshMirror = { 1: null, 2: null };
  function updateHeat() {
    if (!state.floorHeat) {
      [1, 2].forEach((f) => {
        if (heatMesh[f]) heatMesh[f].visible = false;
        if (heatMeshMirror[f]) heatMeshMirror[f].visible = false;
      });
      return;
    }
    [1, 2].forEach((f) => {
      const show = state.floor === "both" || state.floor === String(f);

      const key = state.cond + "|" + state.band + "|" + state.metric + "|" + f;
      let tex = heatCache.get(key);
      if (!tex) {
        tex = makeHeatTexture(f);
        heatCache.set(key, tex);
      }
      if (!heatMesh[f]) {
        const m = new THREE.Mesh(
          new THREE.PlaneGeometry(roomW, roomD),
          new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
        m.rotation.x = -Math.PI / 2;
        m.position.set(0, (f - 1) * FH + 0.01, 0);
        heatMesh[f] = m;
        scene.add(m);
      }
      heatMesh[f].material.map = tex;
      heatMesh[f].material.needsUpdate = true;
      heatMesh[f].visible = show;

      // 北侧隔壁热力（1F / 2F 各一块）
      const mkey = state.cond + "|" + state.band + "|" + state.metric + "|mirror|" + f;
      let mtex = heatCache.get(mkey);
      if (!mtex) {
        mtex = makeMirrorHeatTexture(f);
        heatCache.set(mkey, mtex);
      }
      if (!heatMeshMirror[f]) {
        const m = new THREE.Mesh(
          new THREE.PlaneGeometry(mrW2, mrD2),
          new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
        m.rotation.x = -Math.PI / 2;
        m.position.set(px((MR2[0] + MR2[2]) / 2), (f - 1) * FH + 0.01,
          pz((MR2[1] + MR2[3]) / 2));
        heatMeshMirror[f] = m;
        scene.add(m);
      }
      heatMeshMirror[f].material.map = mtex;
      heatMeshMirror[f].material.needsUpdate = true;
      heatMeshMirror[f].visible = show;
    });
  }

  // ---------------------------------------------------------------- 路由器 + 天线
  const router = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.26, 0.045, 0.16),
    new THREE.MeshStandardMaterial({ color: 0x2e3647, roughness: 0.5, metalness: 0.4 }));
  router.add(body);

  const antMat = new THREE.MeshStandardMaterial({
    color: 0x8fa2bd, roughness: 0.35, metalness: 0.5,
  });
  const antennas = [];
  const antX = [-0.095, -0.032, 0.032, 0.095];
  antX.forEach((ox) => {
    const pivot = new THREE.Group();
    pivot.position.set(ox, 0.02, -0.07);
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.19, 10), antMat);
    rod.position.y = 0.095;
    pivot.add(rod);
    router.add(pivot);
    antennas.push(pivot);
  });
  router.position.set(px(AP.x), (AP.floor - 1) * FH + (AP.z - 1.0), pz(AP.y));
  scene.add(router);

  // AP 光晕
  const halo = new THREE.Mesh(
    new THREE.RingGeometry(0.22, 0.26, 48),
    new THREE.MeshBasicMaterial({ color: 0x8ab4ff, transparent: true, opacity: 0.85, side: THREE.DoubleSide }));
  halo.rotation.x = -Math.PI / 2;
  halo.position.set(px(AP.x), (AP.floor - 1) * FH + 0.02, pz(AP.y));
  scene.add(halo);

  const apLabel = makeLabel("AP", "#9cc4ff");
  apLabel.position.set(px(AP.x), (AP.floor - 1) * FH + AP.z + 0.42, pz(AP.y));
  apLabel.scale.set(0.44, 0.22, 1);
  labelGroup.add(apLabel);

  // 四根天线分成左右两组，每组对应六朝向里的其中一根；
  // 角度直接从 survey_plan.js 的轴向算：0° = 竖直，45° = 倾斜，90° = 水平。
  function antennaAngles(cond) {
    const axes = AXES[cond] || AXES[COND_IDS[0]];
    return [0, 1, 2, 3].map((i) => {
      const pair = i < 2 ? 0 : 1;
      const a = axes[Math.min(pair, axes.length - 1)] || [0, 1, 0];
      return Math.atan2(a[0], a[1]) * 180 / Math.PI;
    });
  }
  function applyCondVisual(cond) {
    const ang = antennaAngles(cond);
    antennas.forEach((p, i) => {
      p.rotation.z = ang[i] * Math.PI / 180;
    });
  }
  applyCondVisual(state.cond);

  // ---------------------------------------------------------------- 楼层标签
  function makeLabel(text, color) {
    const cv = document.createElement("canvas");
    cv.width = 128; cv.height = 64;
    const c = cv.getContext("2d");
    c.font = "600 34px -apple-system, PingFang SC, sans-serif";
    c.fillStyle = color;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(text, 64, 34);
    const tex = new THREE.CanvasTexture(cv);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, opacity: 0.9 }));
    sp.scale.set(0.62, 0.31, 1);
    return sp;
  }
  const l1 = makeLabel("1F", "#9fb0c9"); l1.position.set(-roomW / 2 - 0.5, 0.35, roomD / 2 + 0.1);
  const l2 = makeLabel("2F", "#9fb0c9"); l2.position.set(-roomW / 2 - 0.5, FH + 0.35, roomD / 2 + 0.1);
  labelGroup.add(l1, l2);

  // 阳台标签（跟随语言切换重建；1F/2F 都标，下层草图也能对上）
  const balCx = (BAL[0] + BAL[2]) / 2, balCy = (BAL[1] + BAL[3]) / 2;
  let balLabels = [];
  function rebuildBalLabel() {
    balLabels.forEach((sp) => {
      labelGroup.remove(sp);
      if (sp.material.map) sp.material.map.dispose();
      sp.material.dispose();
    });
    balLabels = [1, 2].map((f) => {
      const sp = makeLabel(I18N.t("bal"), "#8fb3d9");
      sp.position.set(px(balCx), (f - 1) * FH + 0.55, pz(balCy));
      sp.scale.set(0.62, 0.31, 1);
      labelGroup.add(sp);
      return sp;
    });
  }
  rebuildBalLabel();

  // ---------------------------------------------------------------- UI
  function bindSeg(id, key, cb) {
    const el = document.getElementById(id);
    el.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      [...el.querySelectorAll("button")].forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      state[key] = b.dataset[key];
      cb && cb();
    });
  }
  bindSeg("bandSeg", "band", () => { refresh(true); renderPins(); renderList(); });
  bindSeg("metricSeg", "metric", () => { refresh(true); renderPins(); });
  bindSeg("condSeg", "cond", () => {
    applyCondVisual(state.cond);
    refresh(true);
    renderPins();
    renderList();
  });
  // 两层都有隔壁房间，楼层和房间互不牵制，随便组合。
  bindSeg("floorSeg", "floor", () => { refresh(true); renderPins(); });

  function bindSwitch(id, key, cb) {
    const el = document.getElementById(id);
    el.addEventListener("click", () => {
      state[key] = !state[key];
      el.classList.toggle("on", state[key]);
      cb && cb();
    });
  }
  bindSwitch("swBars", "bars", () => refresh(true));
  bindSwitch("swFloor", "floorHeat", () => updateHeat());
  bindSwitch("swWalls", "walls", () => {
    walls.visible = state.walls;
    glassGroup.visible = state.walls;
  });
  bindSwitch("swSpin", "spin", () => { controls.autoRotate = state.spin; });
  bindSwitch("swLabels", "labels", () => { labelGroup.visible = state.labels; });
  bindSwitch("swDemo", "demo", () => {
    if (state.demo) {
      demoIdx = Math.max(0, COND_IDS.indexOf(state.cond));
      demoClock = 0;
    }
  });

  document.querySelectorAll("[data-view]").forEach((b) => {
    b.addEventListener("click", () => setView(b.dataset.view));
  });

  let camAnim = null;
  function setView(kind) {
    const targets = {
      iso: { p: [10, 10, -16], t: [0, 1.2, -3] },
      front: { p: [0.2, 2.6, 12.5], t: [0, 1.6, 0] },
      top: { p: [0.01, 16.5, 0.6], t: [0, 0, 0] },
    }[kind];
    camAnim = {
      from: camera.position.clone(),
      to: new THREE.Vector3(...targets.p),
      tf: controls.target.clone(),
      tt: new THREE.Vector3(...targets.t),
      k: 0,
    };
  }

  // ---------------------------------------------------------------- 悬停提示
  const tip = document.getElementById("tip");
  const ray = new THREE.Raycaster();
  const mouse = new THREE.Vector2();

  renderer.domElement.addEventListener("pointermove", (e) => {
    mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
    mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
    ray.setFromCamera(mouse, camera);
    const hit = ray.intersectObject(bars, false)[0];
    if (hit && hit.instanceId !== undefined && visible[hit.instanceId]) {
      const i = hit.instanceId;
      const p = points[i];
      const r = vals[i];
      const cfg = metricCfg(state.metric);
      tip.innerHTML = `<b>${cfg.label} ${r.toFixed(cfg.digits)} ${cfg.unit}</b>　${p.floor}F · x ${(p.x - ROOM[0]).toFixed(0)} mm / y ${(p.y - ROOM[1]).toFixed(0)} mm`;
      tip.style.left = e.clientX + 14 + "px";
      tip.style.top = e.clientY + 14 + "px";
      tip.style.opacity = 1;
    } else {
      tip.style.opacity = 0;
    }
  });
  renderer.domElement.addEventListener("pointerleave", () => { tip.style.opacity = 0; });

  // ---------------------------------------------------------------- 测点模式（页内录入）
  // 点地面 → 自动记录 楼层 / 平面坐标 / 到路由器的水平距离和直线距离，
  // RSSI / SNR / TCP 三个因变量手动填。数据存在 localStorage，可导出 CSV。
  const SURVEY = { on: false, floor: AP.floor, pts: [], sel: null, seq: 0 };
  const LS_KEY = "wifi3d.survey.v3";   // v3：A1–D2 网格，旧 A–F 数据不迁移
  let surveyUpdatedAt = 0;

  // 本地测量服务（measure_server.py）的地址。页面用 file:// 打开时走 localhost。
  const SURVEY_API_CANDIDATES = (() => {
    const out = [];
    try {
      const q = new URLSearchParams(location.search).get("api");
      if (q) out.push(q.replace(/\/+$/, ""));
      if (location.protocol === "file:") {
        out.push("http://127.0.0.1:8765", "http://localhost:8765");
      } else {
        out.push(location.origin, "http://127.0.0.1:8765");
      }
    } catch (e) { out.push("http://127.0.0.1:8765"); }
    return out.filter((v, i) => v && out.indexOf(v) === i);
  })();
  let surveyApiBase = SURVEY_API_CANDIDATES[0] || "http://127.0.0.1:8765";
  let surveyServerOk = false;
  let surveyReady = false;
  let surveyPushTimer = null;
  let surveyPolling = false;

  const PLANPTS = Array.isArray(PLANCFG) ? PLANCFG : (PLANCFG.points || []);
  const COMBOS = COND_IDS.flatMap((c) => ["2.4G"].map((b) => [c, b]));
  let seeded = false;
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const d = JSON.parse(raw);
      SURVEY.pts = Array.isArray(d.pts) ? d.pts : [];
      SURVEY.seq = d.seq || SURVEY.pts.reduce((m, p) => Math.max(m, p.id || 0), 0);
      seeded = !!d.seeded;
      surveyUpdatedAt = Number(d.updatedAt) || 0;
    }
  } catch (e) { /* 隐私模式 / 损坏数据，忽略 */ }

  // 公网静态托管（GitHub Pages）没有本地服务、也没有本机 localStorage：
  // 用发布脚本打包进来的 survey.js 快照兜底，访客看到的是实测值而不是模型预测。
  if (!SURVEY.pts.length && window.SURVEY_STATIC &&
      Array.isArray(window.SURVEY_STATIC.pts) && window.SURVEY_STATIC.pts.length) {
    SURVEY.pts = window.SURVEY_STATIC.pts;
    SURVEY.seq = Number(window.SURVEY_STATIC.seq) ||
      SURVEY.pts.reduce((m, p) => Math.max(m, p.id || 0), 0);
    seeded = !!window.SURVEY_STATIC.seeded;
    surveyUpdatedAt = Number(window.SURVEY_STATIC.updatedAt) || 0;
  }

  // 旧记录没有网格坐标时，按 label 从 plan 里补上。
  SURVEY.pts.forEach((p) => {
    if (p.u == null || p.v == null) {
      const q = PLANPTS.find((x) => x.id === p.label);
      if (q) { p.u = q.u; p.v = q.v; }
    }
  });
  // 旧版四朝向 V / 45 / H / X 迁到六组合；旧 X 空记录丢弃。
  let planMigrated = false;
  if (typeof PLANCFG.migrateConds === "function" && PLANCFG.migrateConds(SURVEY.pts)) {
    planMigrated = true;
  }
  // v3 网格恢复「左墙 = 阳台窗」，并把阳台纳入网格：按 label 重新对齐旧记录。
  if (typeof PLANCFG.align === "function" && PLANCFG.align(SURVEY.pts)) {
    planMigrated = true;
  }

  // 把 A1–D2 预置到 6 朝向 × 2 频段 × 2 楼层，用户只需要填三个 DV。
  function seedPlan(replace) {
    if (!PLANPTS.length) return;
    if (replace) { SURVEY.pts = []; SURVEY.seq = 0; SURVEY.sel = null; }
    const has = new Set(SURVEY.pts.map((p) =>
      p.cond + "|" + p.band + "|" + p.floor + "|" + (p.room || "main") + "|" + (p.label || "")));
    COMBOS.forEach(([cond, band]) => {
      PLANPTS.forEach((pt) => {
        (pt.floors || [1, 2]).forEach((floor) => {
          const room = pt.room || "main";
          const key = cond + "|" + band + "|" + floor + "|" + room + "|" + pt.id;
          if (has.has(key)) return;
          SURVEY.seq += 1;
          SURVEY.pts.push({
            id: SURVEY.seq, label: pt.id, x: pt.x, y: pt.y, u: pt.u, v: pt.v, floor, room,
            cond, band, rssi: null, snr: null, mbps: null, planned: true,
          });
          has.add(key);
        });
      });
    });
    seeded = true;
    // 迁移 / 补空记录不算一次数据更新；用户点「重新载入网格」时才刷新时间戳。
    saveSurvey(!!replace);
    renderPins(); renderList(); rebuildIndex(); updateBadge();
  }

  const pinGroup = new THREE.Group();
  scene.add(pinGroup);

  function saveSurvey(bump) {
    const touch = bump !== false;
    const hasValues = SURVEY.pts.some((p) =>
      p.rssi != null || p.snr != null || p.mbps != null);
    if (touch && (hasValues || surveyUpdatedAt)) surveyUpdatedAt = Date.now();
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        pts: SURVEY.pts, seq: SURVEY.seq, seeded, updatedAt: surveyUpdatedAt,
      }));
    } catch (e) { }
    if (touch) scheduleSurveyPush();
  }
  if (planMigrated) {
    // 只改本机坐标，不刷新 updatedAt，避免空记录盖掉服务端已有的测量值。
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        pts: SURVEY.pts, seq: SURVEY.seq, seeded, updatedAt: surveyUpdatedAt,
      }));
    } catch (e) { }
  }

  // ---------------------------------------------------------------- 跨页面同步
  // 测量网站（measure.html）把结果写到本地服务的 data/survey.json；
  // 3D 页面打开时拉取一次，之后每 8 秒检查一次，实现两个页面实时互通。
  function syncDebug(msg) {
    const el = document.getElementById("syncDebug");
    if (el) el.textContent = String(msg);
  }

  function surveyDataScore(pts) {
    return (pts || []).reduce((n, p) =>
      n + (p.rssi != null ? 1 : 0) + (p.snr != null ? 1 : 0) + (p.mbps != null ? 1 : 0), 0);
  }

  function applyServerSurvey(srv) {
    SURVEY.pts = Array.isArray(srv.pts) ? srv.pts : [];
    SURVEY.seq = Math.max(Number(srv.seq) || 0,
      SURVEY.pts.reduce((m, p) => Math.max(m, Number(p.id) || 0), 0));
    seeded = !!srv.seeded;
    surveyUpdatedAt = Number(srv.updatedAt) || 0;
    if (SURVEY.sel && !SURVEY.pts.some((p) => p.id === SURVEY.sel)) SURVEY.sel = null;
    // 旧记录没有网格坐标时补上。
    SURVEY.pts.forEach((p) => {
      if (p.u == null || p.v == null) {
        const q = PLANPTS.find((x) => x.id === p.label);
        if (q) { p.u = q.u; p.v = q.v; }
      }
    });
    // 服务端旧数据也迁到六朝向、按「左墙 = 阳台窗」重新对齐；不刷新时间戳。
    let srvMigrated = false;
    if (typeof PLANCFG.migrateConds === "function" && PLANCFG.migrateConds(SURVEY.pts)) {
      srvMigrated = true;
    }
    if (typeof PLANCFG.align === "function" && PLANCFG.align(SURVEY.pts)) {
      srvMigrated = true;
    }
    // 网格可能扩过（两层都加了隔壁），服务端旧数据也要补齐空记录。
    // seedPlan(false) 只加不删、不刷新时间戳，不会盖掉服务端已有的测量值。
    seedPlan(false);
    if (srvMigrated) scheduleSurveyPush();
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        pts: SURVEY.pts, seq: SURVEY.seq, seeded, updatedAt: surveyUpdatedAt,
      }));
    } catch (e) { }
    rebuildIndex();
    renderPins();
    renderList();
    updateBadge();
    refresh(true);
  }

  function scheduleSurveyPush() {
    if (!surveyServerOk || !surveyReady) return;
    clearTimeout(surveyPushTimer);
    surveyPushTimer = setTimeout(pushSurveyToServer, 550);
  }

  async function pushSurveyToServer() {
    if (!surveyServerOk) return;
    try {
      await fetch(surveyApiBase + "/api/survey", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pts: SURVEY.pts, seq: SURVEY.seq, seeded,
          updatedAt: surveyUpdatedAt || Date.now(), source: "3d",
        }),
      });
    } catch (e) { /* 服务没开时静默失败，localStorage 仍然可用 */ }
  }

  async function initSurveyServer() {
    // file:// 直接打开、或 GitHub Pages 这种静态托管时没有本地服务，
    // 跳过探测，避免控制台报错；数据用 localStorage / survey.js 快照。
    const noServer = location.protocol === "file:" ||
      (/\.github\.io$/.test(location.hostname) &&
        !new URLSearchParams(location.search).get("api"));
    if (noServer) {
      surveyReady = true;
      surveyServerOk = false;
      syncDebug("offline (static)");
      return;
    }
    syncDebug("probe " + SURVEY_API_CANDIDATES.join(" | "));
    for (const base of SURVEY_API_CANDIDATES) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      try {
        const r = await fetch(base + "/api/health", { cache: "no-store", signal: ctrl.signal });
        const j = await r.json();
        if (j && j.ok) {
          surveyApiBase = base;
          surveyServerOk = true;
          break;
        }
      } catch (e) { /* 试下一个地址 */ } finally {
        clearTimeout(t);
      }
    }
    if (!surveyServerOk) {
      syncDebug("offline; candidates=" + SURVEY_API_CANDIDATES.join(" | "));
      surveyReady = true;
      return;
    }
    syncDebug("online " + surveyApiBase);

    let pullOk = false;
    let tookServer = false;
    try {
      const r = await fetch(surveyApiBase + "/api/survey", { cache: "no-store" });
      const j = await r.json();
      pullOk = true;
      if (j && j.ok && j.data && Array.isArray(j.data.pts)) {
        const srv = j.data;
        const lf = surveyDataScore(SURVEY.pts);
        const sf = surveyDataScore(srv.pts);
        const lu = surveyUpdatedAt || 0;
        const su = Number(srv.updatedAt) || 0;
        let takeServer;
        if (lu && su) {
          if (su > lu) takeServer = true;
          else if (lu > su) takeServer = false;
          else takeServer = sf > lf;
        } else {
          takeServer = sf > lf || (sf === lf && su > lu);
        }
        syncDebug("pull lf=" + lf + " sf=" + sf + " lu=" + lu + " su=" + su +
          " take=" + takeServer);
        if (takeServer) {
          applyServerSurvey(srv);
          tookServer = true;
        }
      } else {
        syncDebug("pull no data");
      }
    } catch (e) {
      syncDebug("pull error " + (e && e.message ? e.message : e));
    }

    surveyReady = true;
    if (pullOk && !tookServer) scheduleSurveyPush();
    syncDebug((document.getElementById("syncDebug") || {}).textContent +
      " -> ready took=" + tookServer);
  }

  async function pollSurveyServer() {
    if (!surveyServerOk || !surveyReady || surveyPolling || document.hidden) return;
    // 正在编辑输入框时不要被远端数据打断。
    const ae = document.activeElement;
    if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA") && ptEditEl.contains(ae)) return;
    surveyPolling = true;
    try {
      const r = await fetch(surveyApiBase + "/api/survey", { cache: "no-store" });
      const j = await r.json();
      if (j && j.ok && j.data && Array.isArray(j.data.pts)) {
        const su = Number(j.data.updatedAt) || 0;
        if (su > (surveyUpdatedAt || 0)) applyServerSurvey(j.data);
      }
    } catch (e) { /* 服务停了就保持本机数据 */ } finally {
      surveyPolling = false;
    }
  }

  function pinColor(p) {
    const v = p[metricCfg(state.metric).field];
    return v == null ? new THREE.Color(0x8fa7c9) : colorSRGB(v, state.metric);
  }

  function disp(p) { return p.label || ("#" + p.id); }

  function makeTag(text, color) {
    const cv = document.createElement("canvas");
    cv.width = 384; cv.height = 64;
    const c = cv.getContext("2d");
    c.font = "600 27px -apple-system, PingFang SC, sans-serif";
    c.textAlign = "center"; c.textBaseline = "middle";
    c.fillStyle = "rgba(6,10,18,.72)";
    const w = Math.min(372, c.measureText(text).width + 26);
    c.fillRect((384 - w) / 2, 8, w, 48);
    c.fillStyle = color || "#dce9ff";
    c.fillText(text, 192, 33);
    const tex = new THREE.CanvasTexture(cv);
    tex.encoding = THREE.sRGBEncoding;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, depthTest: false,
      opacity: 0.98,
    }));
    sp.scale.set(1.34, 0.223, 1);
    sp.renderOrder = 30;
    return sp;
  }

  // 1F 北侧镜像房间标签 + 2.6 m 间隔标签（跟随中英文切换重建）
  const mirrorRoomLabelGroup = new THREE.Group();
  labelGroup.add(mirrorRoomLabelGroup);
  function rebuildMirrorRoomLabel() {
    while (mirrorRoomLabelGroup.children.length) {
      const sp = mirrorRoomLabelGroup.children.pop();
      if (sp.material) {
        if (sp.material.map) sp.material.map.dispose();
        sp.material.dispose();
      }
    }
    // 只保留 2.6 m 间隔标注，不给隔壁房间起名字；1F / 2F 各一条。
    [0, FH].forEach((baseY) => {
      const dim = makeTag("2.6 m", "#ffd166");
      dim.position.set(px(PLAN.main[0] + 255), baseY + 0.55,
        pz(NORTH_OUTER + (MIRROR_GAP * MM) / 2));
      dim.scale.set(2.2, 0.367, 1);
      mirrorRoomLabelGroup.add(dim);
    });
  }
  rebuildMirrorRoomLabel();

  // 双行地面标签：第一行点名（有 RSSI 时带上），第二行到两面墙的距离
  function makeTag2(line1, line2, color) {
    const cv = document.createElement("canvas");
    cv.width = 512; cv.height = 128;
    const c = cv.getContext("2d");
    c.textAlign = "center"; c.textBaseline = "middle";
    c.fillStyle = "rgba(6,10,18,.78)";
    c.fillRect(4, 4, 504, 120);
    c.fillStyle = color || "#dce9ff";
    c.font = "700 36px -apple-system, PingFang SC, sans-serif";
    c.fillText(line1, 256, 38);
    c.fillStyle = "#9cc4ff";
    c.font = "500 24px -apple-system, PingFang SC, sans-serif";
    c.fillText(line2, 256, 92);
    const tex = new THREE.CanvasTexture(cv);
    tex.encoding = THREE.sRGBEncoding;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, depthTest: false,
      opacity: 0.98,
    }));
    sp.scale.set(1.55, 0.3875, 1);
    sp.renderOrder = 30;
    return sp;
  }

  function horizDist(p) {
    return Math.hypot((p.x - AP.x) / MM, (p.y - AP.y) / MM);
  }

  // 到左墙（u）和到下墙（v）的距离，单位 m
  function wallDisp(p) {
    let u = p.u, v = p.v;
    if (u == null || v == null) {
      const o = PLANCFG.origin || { x: PLAN.origin[0], y: PLAN.origin[1] };
      u = (o.x - p.x) / MM;
      v = (p.y - o.y) / MM;
    }
    return [u, v];
  }

  function wallText(p) {
    const [u, v] = wallDisp(p);
    return I18N.t("wallL") + " " + u.toFixed(2) + " m · " +
           I18N.t("wallB") + " " + v.toFixed(2) + " m";
  }

  function renderPins() {
    while (pinGroup.children.length) {
      const g = pinGroup.children.pop();
      g.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          if (o.material.map) o.material.map.dispose();
          o.material.dispose();
        }
      });
    }
    SURVEY.pts.forEach((p) => {
      if (p.cond !== state.cond || p.band !== state.band) return;
      if (state.floor !== "both" && String(p.floor) !== state.floor) return;
      if ((p.room || "main") !== state.room) return;
      const g = new THREE.Group();
      const y0 = (p.floor - 1) * FH;
      const col = pinColor(p);
      const mat = new THREE.MeshBasicMaterial({
        color: col, transparent: true, opacity: 0.98, side: THREE.DoubleSide,
        depthTest: false, depthWrite: false,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.12, 0.155, 28), mat);
      ring.rotation.x = -Math.PI / 2; ring.position.y = y0 + 0.014;
      ring.renderOrder = 24; g.add(ring);
      const dot = new THREE.Mesh(new THREE.CircleGeometry(0.052, 24), mat);
      dot.rotation.x = -Math.PI / 2; dot.position.y = y0 + 0.015;
      dot.renderOrder = 24; g.add(dot);
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.30, 8), mat);
      stem.position.y = y0 + 0.15; stem.renderOrder = 24; g.add(stem);
      // 标签只给当前正在测的楼层，避免两层同一点位的文字叠在一起。
      if (p.floor === SURVEY.floor) {
        let head = disp(p);
        if (p.rssi != null) head += " · " + p.rssi.toFixed(0) + " dBm";
        else if (p.fail) head += " · 收不到";
        const tag = makeTag2(head, wallText(p));
        tag.position.y = y0 + 0.50;
        g.add(tag);
      }
      g.position.set(px(p.x), 0, pz(p.y));
      pinGroup.add(g);
    });
  }

  // 到路由器的距离圈：1/2/3/4 m
  const ringGroup = new THREE.Group();
  [1, 2, 3, 4].forEach((r) => {
    const m = new THREE.Mesh(
      new THREE.RingGeometry(r - 0.006, r + 0.006, 96),
      new THREE.MeshBasicMaterial({ color: 0x34435c, transparent: true, opacity: 0.55, side: THREE.DoubleSide }));
    m.rotation.x = -Math.PI / 2;
    ringGroup.add(m);
  });
  ringGroup.position.set(px(AP.x), 0.006, pz(AP.y));
  scene.add(ringGroup);

  // 测量网格：4 条竖线 × 2 条横线，交点上放测点
  const gridGroup = new THREE.Group();
  const gridLineMat = new THREE.LineBasicMaterial({
    color: 0xd7e9ff, transparent: true, opacity: 0.8,
  });
  const O = (PLANCFG && PLANCFG.origin) || { x: PLAN.origin[0], y: PLAN.origin[1] };
  const US = [...new Set(PLANPTS.map((p) => p.u).filter((v) => v != null))].sort((a, b) => a - b);
  const VS = [...new Set(PLANPTS.map((p) => p.v).filter((v) => v != null))].sort((a, b) => a - b);

  // 镜像房间网格（1F 北侧），单独一组，跟随 survey 开关和 1F 显示。
  const mirrorGridGroup = new THREE.Group();
  gridGroup.add(mirrorGridGroup);
  function mirrorGridSeg(x1, y1, x2, y2) {
    const g = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(px(x1), 0.019, pz(y1)),
      new THREE.Vector3(px(x2), 0.019, pz(y2)),
    ]);
    mirrorGridGroup.add(new THREE.Line(g, gridLineMat));
  }

  function gridSeg(x1, y1, x2, y2) {
    const g = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(px(x1), 0.019, pz(y1)),
      new THREE.Vector3(px(x2), 0.019, pz(y2)),
    ]);
    gridGroup.add(new THREE.Line(g, gridLineMat));
  }
  US.forEach((u) => {
    const x = O.x - u * MM;
    if (x < MAIN[2]) gridSeg(x, ROOM[1], x, ROOM[3]);
    else gridSeg(x, BAL[1], x, ROOM[3]);
  });
  VS.forEach((v) => {
    const y = O.y + v * MM;
    // 横线铺满主房间和阳台；中间留出门洞墙的缺口。
    gridSeg(ROOM[0], y, MAIN[2], y);
    gridSeg(BAL[0], y, BAL[2], y);
  });
  // 镜像房间网格：同一套 u/v，从镜像原点向南量 v。
  const MO = { x: O.x, y: mirrorY(O.y) };
  US.forEach((u) => {
    const x = MO.x - u * MM;
    mirrorGridSeg(x, MR2[1], x, MR2[3]);
  });
  VS.forEach((v) => {
    const y = MO.y - v * MM;
    mirrorGridSeg(MR2[0], y, MR2[2], y);
  });
  // O 点十字 + 标签
  const oCrossMat = new THREE.LineBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.95 });
  const ox = px(O.x), oz = pz(O.y);
  const oCross = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(ox - 0.12, 0.022, oz), new THREE.Vector3(ox + 0.12, 0.022, oz),
    new THREE.Vector3(ox, 0.022, oz - 0.12), new THREE.Vector3(ox, 0.022, oz + 0.12),
  ]);
  gridGroup.add(new THREE.LineSegments(oCross, oCrossMat));
  const oTag = makeTag("O · 0,0", "#ffd166");
  oTag.position.set(px(O.x - 420), 0.34, pz(O.y - 520));
  oTag.scale.set(0.94, 0.157, 1);
  gridGroup.add(oTag);
  scene.add(gridGroup);

  function updateRings() {
    const y0 = (SURVEY.floor - 1) * FH;
    ringGroup.position.y = y0 + 0.006;
    ringGroup.visible = SURVEY.on;
    gridGroup.position.y = y0;
    gridGroup.visible = SURVEY.on;
    // 隔壁网格跟着放点楼层走；1F / 2F 都有隔壁，所以不再按楼层隐藏。
    mirrorGridGroup.visible = SURVEY.on;
  }

  const ptListEl = document.getElementById("ptList");
  const ptEditEl = document.getElementById("ptEdit");

  function selPoint() {
    for (let i = 0; i < SURVEY.pts.length; i++) if (SURVEY.pts[i].id === SURVEY.sel) return SURVEY.pts[i];
    return null;
  }

  function renderEditor() {
    const p = selPoint();
    if (!p || p.cond !== state.cond || p.band !== state.band) { ptEditEl.hidden = true; return; }
    ptEditEl.hidden = false;
    const d = horizDist(p);
    const dy = (p.floor - AP.floor) * FH;
    const d3 = Math.sqrt(d * d + dy * dy);
    document.getElementById("edHead").textContent =
      disp(p) + " · " + p.floor + "F · AP " + d.toFixed(2) + " m / 3D " + d3.toFixed(2) + " m" +
      (p.fail ? " · 收不到" : "");
    const gEl = document.getElementById("edGrid");
    if (gEl) gEl.textContent = wallText(p);
    const failed = !!p.fail;
    const edR = document.getElementById("edRssi");
    const edS = document.getElementById("edSnr");
    const edM = document.getElementById("edMbps");
    edR.value = p.rssi == null ? "" : p.rssi;
    edS.value = p.snr == null ? "" : p.snr;
    edM.value = p.mbps == null ? "" : p.mbps;
    edR.placeholder = failed && p.rssi == null ? "收不到" : "";
    edS.placeholder = failed && p.snr == null ? "收不到" : "";
    edM.placeholder = failed && p.mbps == null ? "0" : "";

    const link = document.getElementById("edMeasure");
    if (link) {
      link.hidden = !p.label || STATIC_HOST;
      if (p.label && !STATIC_HOST) {
        try {
          const u = new URL("measure.html", location.href);
          u.searchParams.set("band", p.band);
          u.searchParams.set("cond", p.cond);
          u.searchParams.set("floor", String(p.floor));
          u.searchParams.set("point", p.label);
          u.searchParams.set("auto", "1");
          if (location.protocol === "file:") u.searchParams.set("api", "http://127.0.0.1:8765");
          link.href = u.href;
        } catch (e) { link.href = "measure.html"; }
      }
    }
  }

  function renderList() {
    const list = SURVEY.pts
      .filter((p) => p.cond === state.cond && p.band === state.band &&
        p.floor === SURVEY.floor && (p.room || "main") === state.room)
      .sort((a, b) => String(a.label || a.id).localeCompare(String(b.label || b.id)) || (a.id - b.id));
    if (!list.length) {
      ptListEl.innerHTML = '<div class="empty">' + I18N.t("empty") + "</div>";
    } else {
      ptListEl.innerHTML = list.map((p) => {
        const failed = !!p.fail;
        const v = [
          p.rssi == null ? (failed ? "收不到" : "—") : p.rssi,
          p.snr == null ? (failed ? "收不到" : "—") : p.snr,
          p.mbps == null ? (failed ? "0" : "—") : p.mbps,
        ].join(" / ");
        return '<div class="pt' + (p.id === SURVEY.sel ? " sel" : "") +
          (failed ? " fail" : "") + '" data-id="' + p.id + '">' +
          '<span class="n">' + disp(p) + "</span>" +
          '<span class="d">' + wallDisp(p).map((x) => x.toFixed(2)).join(" / ") + " m</span>" +
          '<span class="v">' + v + "</span>" +
          '<button class="x" data-del="' + p.id + '">✕</button></div>';
      }).join("");
    }
    renderEditor();
  }

  function rebuildIndex() {
    measIndex.clear();
    const add = (m) => {
      const k = m.cond + "|" + m.band + "|" + m.floor + "|" + (m.room || "main");
      if (!measIndex.has(k)) measIndex.set(k, []);
      measIndex.get(k).push(m);
    };
    MEAS.forEach(add);
    SURVEY.pts.forEach((p) => {
      if (p.rssi != null || p.snr != null || p.mbps != null) add(p);
    });
    heatCache.clear();
  }

  function addPointAt(cx, cy) {
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((cx - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((cy - rect.top) / rect.height) * 2 + 1;
    ray.setFromCamera(mouse, camera);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(SURVEY.floor - 1) * FH);
    const hit = new THREE.Vector3();
    if (!ray.ray.intersectPlane(plane, hit)) return;
    const x = Math.round(hit.x * MM + CX);
    const y = Math.round(CY - hit.z * MM);
    if (state.room === "mirror") {
      if (!inMirrorMain(x, y) && !inMirrorBalcony(x, y)) return;
    } else {
      if (!inMain(x, y) && !inBalcony(x, y)) return;
    }

    SURVEY.seq += 1;
    const p = {
      id: SURVEY.seq, label: "", x, y,
      floor: SURVEY.floor,
      room: state.room,
      cond: state.cond, band: state.band,
      rssi: null, snr: null, mbps: null,
    };
    SURVEY.pts.push(p);
    SURVEY.sel = p.id;
    saveSurvey(); renderPins(); renderList(); rebuildIndex(); updateBadge();
    refresh(true);
  }

  let pdown = null;
  renderer.domElement.addEventListener("pointerdown", (e) => {
    if (e.button === 0) pdown = { x: e.clientX, y: e.clientY };
  });
  renderer.domElement.addEventListener("pointerup", (e) => {
    if (!SURVEY.on || !pdown) { pdown = null; return; }
    const moved = Math.hypot(e.clientX - pdown.x, e.clientY - pdown.y);
    pdown = null;
    if (moved > 6) return;                 // 拖动旋转不算点击
    addPointAt(e.clientX, e.clientY);
  });

  let editTimer = null;
  function bindEditor(id, key) {
    const el = document.getElementById(id);
    el.addEventListener("input", () => {
      const p = selPoint(); if (!p) return;
      const v = el.value.trim();
      p[key] = v === "" ? null : Number(v);
      if (isNaN(p[key])) p[key] = null;
      saveSurvey(); renderList(); updateBadge();
      clearTimeout(editTimer);
      editTimer = setTimeout(() => { renderPins(); rebuildIndex(); refresh(true); }, 260);
    });
    // RSSI 一定是负数；手填成 38 时在失焦后自动改成 -38。
    el.addEventListener("change", () => {
      const p = selPoint(); if (!p) return;
      if (key === "rssi" && p.rssi != null && p.rssi > 0) {
        p.rssi = -p.rssi;
        el.value = p.rssi;
        saveSurvey(); renderList(); updateBadge();
        renderPins(); rebuildIndex(); refresh(true);
      }
    });
  }
  bindEditor("edRssi", "rssi");
  bindEditor("edSnr", "snr");
  bindEditor("edMbps", "mbps");

  ptListEl.addEventListener("click", (e) => {
    const del = e.target.closest("[data-del]");
    if (del) {
      const id = Number(del.dataset.del);
      SURVEY.pts = SURVEY.pts.filter((p) => p.id !== id);
      if (SURVEY.sel === id) SURVEY.sel = null;
      saveSurvey(); renderPins(); renderList(); rebuildIndex(); updateBadge();
      refresh(true);
      return;
    }
    const row = e.target.closest(".pt");
    if (row) { SURVEY.sel = Number(row.dataset.id); renderList(); }
  });

  document.getElementById("edDone").addEventListener("click", () => {
    SURVEY.sel = null; renderList();
  });
  document.getElementById("edDel").addEventListener("click", () => {
    if (SURVEY.sel == null) return;
    SURVEY.pts = SURVEY.pts.filter((p) => p.id !== SURVEY.sel);
    SURVEY.sel = null;
    saveSurvey(); renderPins(); renderList(); rebuildIndex(); updateBadge();
    refresh(true);
  });

  const swSurvey = document.getElementById("swSurvey");
  swSurvey.addEventListener("click", () => {
    SURVEY.on = !SURVEY.on;
    swSurvey.classList.toggle("on", SURVEY.on);
    renderer.domElement.style.cursor = SURVEY.on ? "crosshair" : "";
    document.getElementById("surveyHint").style.color = SURVEY.on ? "#b9f6cf" : "";
    updateRings();
  });

  document.querySelectorAll("#placeSeg button").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#placeSeg button").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      SURVEY.floor = Number(b.dataset.place);
      updateRings();
      renderPins();
      renderList();
    });
  });

  document.querySelectorAll("#roomSeg button").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll("#roomSeg button").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      state.room = b.dataset.room;
      // 两层都有隔壁，放点楼层保持不变，只换房间。
      updateRings();
      renderPins();
      renderList();
    });
  });

  document.getElementById("btnExport").addEventListener("click", () => {
    const head = "cond,band,floor,room,point,x,y,rssi,snr,mbps,note\n";
    const rows = SURVEY.pts.map((p) => [
      p.cond, p.band, p.floor, p.room || "main", p.label || p.id, p.x, p.y,
      p.rssi == null ? "" : p.rssi,
      p.snr == null ? "" : p.snr,
      p.mbps == null ? "" : p.mbps,
      p.fail ? "收不到" : "wifi3d",
    ].join(","));
    const csv = "\ufeff" + head + rows.join("\n") + "\n";
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "measurements.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  });

  document.getElementById("btnClear").addEventListener("click", () => {
    if (!SURVEY.pts.length) return;
    if (!window.confirm(I18N.t("confirmClear"))) return;
    SURVEY.pts = []; SURVEY.sel = null; SURVEY.seq = 0;
    saveSurvey(); renderPins(); renderList(); rebuildIndex(); updateBadge();
    refresh(true);
  });

  const btnPlan = document.getElementById("btnPlan");
  if (btnPlan) btnPlan.addEventListener("click", () => {
    if (SURVEY.pts.length && !window.confirm(I18N.t("confirmPlan"))) return;
    seedPlan(true);
    refresh(true);
  });

  I18N.on(() => {
    renderPins();
    renderList();
    rebuildBalLabel();
    rebuildMirrorRoomLabel();
    updateBadge();
  });

  // ---------------------------------------------------------------- 截图模式
  // ?shot=hero（无 UI）/ ?shot=preview（带面板），供无头 Chrome 生成 README 截图。
  (function shotMode() {
    let mode = null;
    try { mode = new URLSearchParams(location.search).get("shot"); } catch (e) { }
    if (mode !== "hero" && mode !== "preview") return;
    const q = (s) => document.querySelector(s);
    state.spin = false; controls.autoRotate = false;
    if (q("#swSpin")) q("#swSpin").classList.remove("on");
    if (q('#bandSeg [data-band="2.4G"]')) q('#bandSeg [data-band="2.4G"]').click();
    if (q('#floorSeg [data-floor="both"]')) q('#floorSeg [data-floor="both"]').click();
    if (!SURVEY.on) q("#swSurvey").click();
    SURVEY.floor = 2;
    if (q('#placeSeg [data-place="2"]')) q('#placeSeg [data-place="2"]').click();
    q("#ptEdit").hidden = true;
    q("#tip").style.opacity = "0";
    if (mode === "hero") {
      [".panel", ".topbar", ".legend", ".status", "#ptEdit", "#tip"].forEach((sel) => {
        const el = q(sel); if (el) el.style.display = "none";
      });
      camera.position.set(11, 9, -17);
      controls.target.set(0, 1.2, -3);
    } else {
      camera.position.set(10, 10, -16);
      controls.target.set(0, 1.2, -3);
    }
    controls.update();
    renderer.render(scene, camera);
  })();

  // ---------------------------------------------------------------- 循环
  const clock = new THREE.Clock();
  let demoClock = 0, demoIdx = 0;

  function animate() {
    requestAnimationFrame(animate);
    const dt = Math.min(clock.getDelta(), 0.05);

    // 柱子高度缓动
    let dirty = false;
    for (let i = 0; i < points.length; i++) {
      const target = tgtH[i];
      if (Math.abs(curH[i] - target) > 0.002) {
        curH[i] += (target - curH[i]) * Math.min(1, dt * 9);
        dirty = true;
      } else {
        curH[i] = target;
      }
      const h = Math.max(curH[i], 0.0001);
      const s = visible[i] ? 1 : 0.0001;      // 隐藏时连直径一起缩掉，否则会留一圈薄片
      mtx.makeScale(s, h, s);
      mtx.setPosition(points[i].X, points[i].baseY, points[i].Z);
      bars.setMatrixAt(i, mtx);
    }
    if (dirty || !bars.userData.init) {
      bars.instanceMatrix.needsUpdate = true;
      bars.userData.init = true;
    }

    // 相机预设缓动
    if (camAnim) {
      camAnim.k = Math.min(1, camAnim.k + dt * 2.2);
      const k = 1 - Math.pow(1 - camAnim.k, 3);
      camera.position.lerpVectors(camAnim.from, camAnim.to, k);
      controls.target.lerpVectors(camAnim.tf, camAnim.tt, k);
      if (camAnim.k >= 1) camAnim = null;
    }

    // 自动演示朝向
    if (state.demo) {
      demoClock += dt;
      if (demoClock > 3.2) {
        demoClock = 0;
        demoIdx = (demoIdx + 1) % COND_IDS.length;
        const c = COND_IDS[demoIdx];
        document.querySelectorAll("#condSeg button").forEach((b) => {
          b.classList.toggle("on", b.dataset.cond === c);
        });
        state.cond = c;
        applyCondVisual(c);
        refresh(true);
      }
    }

    // 天线呼吸光
    halo.material.opacity = 0.55 + 0.3 * Math.sin(performance.now() * 0.002);

    controls.update();
    renderer.render(scene, camera);
  }

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // 初始化
  function updateBadge() {
    const el = document.getElementById("dataBadge");
    if (!el) return;
    const n = MEAS.filter((m) => m.band === state.band && m.rssi != null).length +
      SURVEY.pts.filter((p) => p.rssi != null && p.band === state.band).length;
    if (!n) {
      el.textContent = I18N.t("model");
      el.style.borderColor = "#3a2f18";
      el.style.background = "#241d0e";
      el.style.color = "#eab308";
      return;
    }
    el.textContent = I18N.t(n === 1 ? "meas1" : "meas", { n: n });
    el.style.borderColor = "#2f7f4a";
    el.style.background = "#16311f";
    el.style.color = "#b9f6cf";
  }
  // 每次打开都补齐缺失的空记录（幂等：只加不删、不刷新时间戳）。
  // 这样网格一扩（比如两层都加了隔壁），新测点会自动出现在列表里。
  seedPlan(false);
  rebuildIndex();
  renderPins();
  renderList();
  updateRings();
  updateBadge();
  refresh(false);
  initSurveyServer();
  setInterval(pollSurveyServer, 8000);
  animate();

  // 调试用
  window.__3d = { scene, camera, renderer, controls, points, bars, walls, state, survey: SURVEY, pins: pinGroup, rings: ringGroup, refresh, rebuildIndex };
})();
