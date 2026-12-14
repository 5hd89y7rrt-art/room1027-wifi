/* 极简双语切换：所有带 data-i18n 的元素都会被替换。
 * 语言存在 localStorage，刷新后保持。 */
window.I18N = (function () {
  const D = {
    zh: {
      brand: "3D Wi-Fi 覆盖",
      sub: "六种天线朝向 × 跨越钢筋混凝土楼板",
      hint: "拖动旋转 · 滚轮缩放 · 右键平移 · 悬停立柱看数值",
      model: "示意数据 · 模型预测",
      meas: "实测数据 · {n} 点 · IDW 插值",
      meas1: "实测数据 · 1 点 · IDW 插值",
      band: "频段", cond: "天线朝向", floor: "楼层",
      metric: "指标", metricHint: "热力图、信号柱和色标一起切换",
      display: "显示", view: "视角", survey: "测点",
      both: "两层",
      cVV: "双竖直", cV45: "竖+45°", cVH: "竖+水平",
      c4545: "双45°", c45H: "45°+水平", cHH: "双水平",
      bars: "3D 信号柱", heat: "地面热力", walls: "墙体",
      spin: "自动旋转", demo: "自动演示朝向", labels: "文字标签",
      iso: "等轴", front: "正面", top: "俯视",
      lg1: "不可用", lg2: "边缘", lg3: "可用", lg4: "良好", lg5: "极佳",
      stPts: "采样柱", st1: "1F 均值", st2: "2F 均值", stDrop: "跨层差",
      surveyMode: "测点模式",
      surveyHint: "A1–D2 网格。A 列在阳台里；标签 = 到阳台侧墙（窗）/ 下墙距离。每点填 3 个值。",
      exportCsv: "导出 CSV", clear: "清空", empty: "还没有测点",
      placeOn: "放点楼层",
      edRssi: "RSSI", edSnr: "SNR", edMbps: "TCP",
      done: "完成", del: "删除", selHint: "在左侧列表点一个测点来编辑",
      confirmClear: "确定清空全部测点？",
      confirmPlan: "重新载入网格会清空已填的数据，继续？",
      reloadPlan: "重新载入 A1–D2 网格",
      bal: "阳台", m: "m", roomMain: "主房间", roomMirror: "另一间",
      wallL: "阳台侧", wallB: "下墙",
      measureLink: "打开测量网站测这个点 ↗",
      measureSite: "测量网站 ↗",
    },
    en: {
      brand: "3D Wi-Fi Coverage",
      sub: "six antenna orientations × through a concrete slab",
      hint: "Drag to orbit · scroll to zoom · right-drag to pan · hover a bar",
      model: "Synthetic · model prediction",
      meas: "Measured · {n} points · IDW",
      meas1: "Measured · 1 point · IDW",
      band: "Band", cond: "Antenna orientation", floor: "Floor",
      metric: "Metric", metricHint: "Heatmap, bars and color scale switch together",
      display: "Display", view: "Camera", survey: "Survey",
      both: "Both",
      cVV: "both vertical", cV45: "V + 45°", cVH: "V + horizontal",
      c4545: "both 45°", c45H: "45° + horizontal", cHH: "both horizontal",
      bars: "3D signal bars", heat: "Floor heatmap", walls: "Walls",
      spin: "Auto-rotate", demo: "Auto-cycle orientation", labels: "Labels",
      iso: "Isometric", front: "Front", top: "Top",
      lg1: "unusable", lg2: "edge", lg3: "usable", lg4: "good", lg5: "excellent",
      stPts: "Samples", st1: "1F mean", st2: "2F mean", stDrop: "Floor gap",
      surveyMode: "Survey mode",
      surveyHint: "A1–D2 grid. Column A is in the balcony; labels = distance to the balcony-side wall (window) / bottom wall. Fill 3 values per point.",
      exportCsv: "Export CSV", clear: "Clear", empty: "No points yet",
      placeOn: "Place on",
      edRssi: "RSSI", edSnr: "SNR", edMbps: "TCP",
      done: "Done", del: "Delete", selHint: "Pick a point in the list to edit it",
      confirmClear: "Clear all survey points?",
      confirmPlan: "Reloading the grid will erase the values you entered. Continue?",
      reloadPlan: "Reload grid A1–D2",
      bal: "Balcony", m: "m", roomMain: "Main room", roomMirror: "Other room",
      wallL: "Balcony side", wallB: "Bottom",
      measureLink: "Open measurement site for this point ↗",
      measureSite: "Measure ↗",
    },
  };

  // v2：默认中文；URL ?lang=en / ?lang=zh 可强制指定，方便分享英文版。
  const LANG_KEY = "wifi3d.lang.v2";
  let lang = "zh";
  try {
    const q = new URLSearchParams(location.search).get("lang");
    if (q === "en" || q === "zh") lang = q;
    else {
      const saved = localStorage.getItem(LANG_KEY) || localStorage.getItem("wifi3d.lang");
      if (saved === "en" || saved === "zh") lang = saved;
    }
  } catch (e) { }
  const subs = [];

  function t(key, vars) {
    let s = (D[lang] && D[lang][key]) || (D.zh[key] || key);
    if (vars) Object.keys(vars).forEach((k) => { s = s.replace("{" + k + "}", vars[k]); });
    return s;
  }

  function apply() {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("#langSeg button").forEach((b) => {
      b.classList.toggle("on", b.dataset.lang === lang);
      b.setAttribute("aria-pressed", b.dataset.lang === lang ? "true" : "false");
    });
    subs.forEach((fn) => { try { fn(lang); } catch (e) {} });
  }

  function setLang(l) {
    lang = l === "en" ? "en" : "zh";
    try { localStorage.setItem(LANG_KEY, lang); } catch (e) {}
    apply();
  }

  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.querySelectorAll("#langSeg button").forEach((b) => {
      b.addEventListener("click", () => setLang(b.dataset.lang));
    });
  });

  return {
    t,
    apply,
    get lang() { return lang; },
    set(l) { setLang(l); },
    on(fn) { subs.push(fn); },
  };
})();
