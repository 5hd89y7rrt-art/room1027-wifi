// 测量网格：以「左墙（阳台窗内侧）与下墙（阳台南墙）的室内交点」为 O。
// 用户视角：阳台在左侧，非阳台侧在右侧；测量距离从左边（阳台窗）量起。
// 从 O 向用户右侧（主房间方向）量 u，向房间里（北）量 v，取网格交点。
//   O = (323179, -77046) mm
//   列 A–D：u = 0.50 / 2.30 / 4.10 / 5.90 m
//   行 1–2：v = 0.70 / 2.10 m
// A 列落在阳台里，B–D 在主房间；阳台参与测量。
// 每层 8 个点，1F/2F 同一坐标，方便成对比较楼板衰减。
// 1F/2F 北侧各有一间隔壁房间（门对门，中间空 2.6 m），用同一套 A1–D2，
// room 字段区分 main / mirror；两间都是 1F + 2F 都有。
(function () {
  const O = { x: 323179, y: -77046 };
  const US = [0.50, 2.30, 4.10, 5.90];
  const VS = [0.70, 2.10];
  const letters = ["A", "B", "C", "D"];
  // 镜像轴：1F 北墙外皮 -74026 mm，往北 2.6 m 是镜像房间南墙外皮。
  const MIRROR_AXIS_Y = -72726;
  function mirrorY(y) { return 2 * MIRROR_AXIS_Y - y; }
  const points = [];
  VS.forEach((v, row) => {
    US.forEach((u, col) => {
      const id = letters[col] + (row + 1);
      const x = O.x - u * 1000;
      const y = O.y + v * 1000;
      points.push({ id, x, y, u, v, room: "main", floors: [1, 2] });
      points.push({ id, x, y: mirrorY(y), u, v, room: "mirror", floors: [1, 2] });
    });
  });

  // 六个朝向 = 两根天线在 V / 45° / H 三档中的两两组合（无序）。
  // axes 是两根天线的轴向（世界坐标，y 向上），3D 模型按最强的
  // 一根天线计算偶极子方向图；测量页只用 id/label。
  const S = Math.SQRT1_2;
  const CONDS = [
    { id: "VV",    label: "VV",    detail: "双竖直",     axes: [[0, 1, 0]] },
    { id: "V45",   label: "V45",   detail: "竖直 + 45°", axes: [[0, 1, 0], [S, S, 0]] },
    { id: "VH",    label: "VH",    detail: "竖直 + 水平", axes: [[0, 1, 0], [1, 0, 0]] },
    { id: "45/45", label: "45/45", detail: "双 45°",      axes: [[S, S, 0]] },
    { id: "45/H",  label: "45/H",  detail: "45° + 水平",  axes: [[S, S, 0], [1, 0, 0]] },
    { id: "HH",    label: "HH",    detail: "双水平",      axes: [[1, 0, 0]] },
  ];

  // 旧版四朝向 V / 45 / H / X -> 新版六组合。
  // V -> VV，45 -> 45/45，H -> HH；X 不在六组合里，空记录直接丢掉。
  const COND_MAP = { V: "VV", "45": "45/45", H: "HH", X: null };
  function valueScore(p) {
    return (p.rssi != null ? 1 : 0) + (p.snr != null ? 1 : 0) + (p.mbps != null ? 1 : 0);
  }
  function migrateConds(pts) {
    if (!Array.isArray(pts)) return false;
    let changed = false;
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      if (!(p.cond in COND_MAP)) continue;
      const to = COND_MAP[p.cond];
      if (to === null) {
        // 只丢空记录；旧 X 如果真的测过，保留下来供导出，不静默删数据。
        if (valueScore(p) === 0) {
          pts.splice(i, 1);
          changed = true;
        }
      } else if (p.cond !== to) {
        p.cond = to;
        changed = true;
      }
    }
    // 迁移后可能出现同一个「朝向+频段+楼层+测点」两条记录
    //（例如旧 V 和新 VV 同时存在）：保留数据更全的一条。
    const best = new Map();
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      const k = [p.cond, p.band, p.floor, p.room || "main", p.label || ("#" + p.id)].join("|");
      const prev = best.get(k);
      if (!prev) {
        best.set(k, p);
        continue;
      }
      if (valueScore(p) > valueScore(prev)) {
        const j = pts.indexOf(prev);
        if (j >= 0) pts.splice(j, 1);
        best.set(k, p);
      } else {
        pts.splice(i, 1);
      }
      changed = true;
    }
    return changed;
  }

  // 旧版本曾把右墙改成主房间东墙；按 label 把记录重新对齐到
  // 「左墙 = 阳台窗」的原网格。保留 RSSI / SNR / TCP，只改平面坐标和距离。
  // key 是 room|floor|id，避免主房间和镜像房间同名标签互相覆盖。
  function align(pts) {
    const byKey = new Map();
    points.forEach((p) => {
      p.floors.forEach((f) => byKey.set(p.room + "|" + f + "|" + p.id, p));
    });
    let changed = false;
    (pts || []).forEach((p) => {
      const room = p.room || "main";
      const q = byKey.get(room + "|" + p.floor + "|" + p.label);
      if (!q) return;
      if (p.x !== q.x || p.y !== q.y || p.u !== q.u || p.v !== q.v) {
        p.x = q.x; p.y = q.y; p.u = q.u; p.v = q.v;
        changed = true;
      }
      if (p.room !== room) { p.room = room; changed = true; }
    });
    return changed;
  }

  window.SURVEY_PLAN = {
    version: 4,
    origin: O,
    spacing: { u: 1.8, v: 1.4 },
    points,
    conds: CONDS,
    migrateConds,
    align,
  };
})();
