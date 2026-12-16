const {
  gearQuota,
  gearHistory,
  recognizeGear,
  renameGearHistory,
  report,
} = require("../../api");
const { when } = require("../../utils/time");

// 拍照前先压一道：chooseMedia 已经要了压缩图，再按文件大小降质量，
// 既省流量也避开后端 6MB 上限。压缩失败就用原图，不阻断识别。
function shrink(path) {
  return new Promise((resolve) => {
    wx.getFileSystemManager().getFileInfo({
      filePath: path,
      success(info) {
        const quality = info.size > 2 * 1024 * 1024 ? 40 : 70;
        wx.compressImage({
          src: path,
          quality,
          success: (r) => resolve(r.tempFilePath),
          fail: () => resolve(path),
        });
      },
      fail: () => resolve(path),
    });
  });
}

// 动作列表在页面里补一个展示用的 meta：细分部位优先，其次大部位，再拼建议组数
function decorate(list) {
  return (list || []).map((x) => ({
    ...x,
    meta: [x.SubMuscle || x.Muscle, x.Sets].filter(Boolean).join(" · "),
  }));
}

Page({
  data: {
    stage: "idle", // idle | loading | result | error
    image: "",
    quota: null,
    quotaText: "",
    upgradeText: "",
    canUpgrade: false,
    result: null,
    historyId: 0,
    history: [],
    openHistory: 0,
    exercises: [],
    hasModelExercise: false,
    steps: [],
    tips: [],
    mistakes: [],
    confidence: 0,
    confClass: "",
    aliases: "",
    altText: "",
    lowConfidence: false,
    tip: "",
  },
  // 从会员页/别的页面回来都要刷新次数和历史，所以放 onShow
  onShow() {
    this.loadQuota();
    this.loadHistory();
  },
  async loadQuota() {
    try {
      this.applyQuota(await gearQuota());
    } catch (e) {
      // 次数只是辅助信息，拿不到不打扰用户
    }
  },
  applyQuota(q) {
    if (!q) return;
    // 会员额度以后端下发的 MemberLimit 为准；老后端没这个字段时按 20 兜底，
    // 不能回落到 Limit（非会员的 Limit 是 3，会拼成「每天 3 次」）
    const memberLimit = q.MemberLimit || 20;
    this.setData({
      quota: q,
      quotaText: q.Member
        ? "会员 · 今日还剩 " + q.Remaining + " 次"
        : "免费体验 · 还剩 " + q.Remaining + " 次",
      upgradeText: "开通会员，每天 " + memberLimit + " 次",
      canUpgrade: !q.Member,
    });
  },
  memberDaily() {
    const q = this.data.quota;
    return (q && q.MemberLimit) || (q && q.Limit) || 20;
  },
  async loadHistory() {
    try {
      const { Items } = await gearHistory();
      this.setData({
        history: (Items || []).map((x) => ({
          ...x,
          When: when(x.CreatedAt),
          Muscles: x.Muscles || [],
          Steps: x.Steps || [],
          Tips: x.Tips || [],
          Mistakes: x.Mistakes || [],
          Actions: decorate(x.Exercises),
        })),
      });
    } catch (e) {
      // 历史只是辅助信息，接口挂了也不影响识别
    }
  },
  upgrade() {
    wx.navigateTo({ url: "/pages/member/index" });
  },
  limitModal(title, content) {
    wx.showModal({
      title,
      content,
      confirmText: "开通会员",
      cancelText: "知道了",
      success: (r) => {
        if (r.confirm) this.upgrade();
      },
    });
  },
  // 历史列表一次只展开一条，再点一次收起
  toggleHistory(e) {
    const id = Number(e.currentTarget.dataset.id);
    this.setData({ openHistory: this.data.openHistory === id ? 0 : id });
  },
  // 「查看最近识别」把结果页收起来，回到空状态并滚到历史
  toHistory() {
    this.setData({ stage: "idle", image: "", openHistory: 0 }, () => {
      wx.pageScrollTo({ selector: ".history", duration: 200 });
    });
  },
  // 结果图和预览图都点了看大图：系统预览能双指放大，比页面上裁过的缩略图有用
  previewImage() {
    const url = this.data.image;
    if (!url) return;
    wx.previewImage({ current: url, urls: [url] });
  },
  async shoot() {
    if (this.data.stage === "loading") return;
    // 次数用完就别再让用户白传一次图，服务端仍然会兜底
    const q = this.data.quota;
    if (q && q.Remaining <= 0) {
      if (q.Member) {
        wx.showModal({
          title: "今天的次数用完了",
          content: "会员每天 " + this.memberDaily() + " 次，明天再来。",
          showCancel: false,
        });
      } else {
        this.limitModal("免费体验已用完", "开通会员每天可以识别 " + this.memberDaily() + " 次。");
      }
      return;
    }
    try {
      const { tempFiles } = await wx.chooseMedia({
        count: 1,
        mediaType: ["image"],
        sourceType: ["camera", "album"],
        sizeType: ["compressed"],
      });
      if (!tempFiles.length) return;
      const path = await shrink(tempFiles[0].tempFilePath);
      this.setData({
        stage: "loading",
        image: path,
        result: null,
        historyId: 0,
        exercises: [],
        hasModelExercise: false,
        tip: "",
      });
      const result = await recognizeGear(path);
      const confidence = result.Confidence || 0;
      const exercises = decorate(result.Exercises);
      this.applyQuota(result.Quota);
      this.setData({
        stage: "result",
        result,
        historyId: result.HistoryID || 0,
        exercises,
        hasModelExercise: exercises.some((x) => x.Source === "model"),
        steps: (result.Steps || []).map((t, i) => ({ n: i + 1, t })),
        tips: (result.Tips || []).map((t, i) => ({ n: i, t })),
        mistakes: (result.Mistakes || []).map((t, i) => ({ n: i, t })),
        confidence: Math.round(confidence * 100),
        // 可信度分三档上色，低置信度同时会出下面的提示卡
        confClass: confidence >= 0.75 ? "ok" : confidence >= 0.5 ? "mid" : "low",
        aliases: (result.Aliases || []).join(" / "),
        altText: (result.Alternatives || []).join(" / "),
        lowConfidence: confidence < 0.5,
      });
      // 新纪录已经落库，顺手把列表刷新，回到空状态就能看到
      this.loadHistory();
    } catch (e) {
      this.fail(e);
    }
  },
  askName(current) {
    return new Promise((resolve) => {
      wx.showModal({
        title: "修改器材名称",
        content: "当前叫「" + current + "」",
        editable: true,
        placeholderText: current,
        confirmText: "保存",
        cancelText: "取消",
        success: (r) => resolve(r.confirm ? String(r.content || "").trim() : ""),
        fail: () => resolve(""),
      });
    });
  },
  async rename(id, current) {
    if (!id) return;
    const name = await this.askName(current);
    if (!name || name === current) return;
    if (Array.from(name).length > 40) {
      wx.showToast({ title: "名称请控制在 40 字以内", icon: "none" });
      return;
    }
    try {
      const r = await renameGearHistory(id, name);
      this.setData({
        history: this.data.history.map((x) => (x.ID === id ? { ...x, Name: r.Name } : x)),
        ...(this.data.historyId === id ? { "result.Name": r.Name } : {}),
      });
      wx.showToast({ title: "已改名", icon: "success" });
    } catch (e) {
      report(e);
    }
  },
  renameResult() {
    if (!this.data.result) return;
    this.rename(this.data.historyId, this.data.result.Name);
  },
  renameHistory(e) {
    const { id, name } = e.currentTarget.dataset;
    this.rename(Number(id), name);
  },
  // 库内动作点进现有动作详情；模型补充的 ID 为 0，点了不跳
  openExercise(e) {
    const id = Number(e.currentTarget.dataset.id);
    if (!id) return;
    wx.navigateTo({ url: "/pages/exercise/index?id=" + id });
  },
  fail(e) {
    // 用户取消选图不是失败，保持当前页面
    if (e && String(e.errMsg || "").indexOf("cancel") >= 0) return;
    if (e && e.quota) this.applyQuota(e.quota);
    if (e && e.status === 429) {
      if (this.data.quota && this.data.quota.Member) {
        wx.showModal({ title: "今天的次数用完了", content: e.message, showCancel: false });
      } else {
        this.limitModal("次数已用完", e.message);
      }
      this.setData({ stage: "idle", image: "" });
      return;
    }
    // 没认出器材：清掉预览，让用户直接重拍
    if (e && e.status === 422) {
      this.setData({ stage: "idle", image: "" });
      wx.showToast({ title: e.message, icon: "none" });
      return;
    }
    if (e && e.status === 503) {
      this.setData({ stage: "idle", image: "" });
      wx.showModal({ title: "识别暂不可用", content: e.message, showCancel: false });
      return;
    }
    this.setData({ stage: "error", tip: (e && e.message) || "识别失败，请重试" });
  },
});
