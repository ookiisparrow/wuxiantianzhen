/* 9 个问题绘本页共用输入框：自动保存到本机（跨手机与电脑实时同步）+ 离线 localStorage 兜底 + 一键汇总复制 */
(function () {
  const STORAGE_KEY = "wxtz_issues_visual_notes_v1";
  const API_URL = "/api/issues-notes";

  const ISSUE_META = [
    { id: "issue-01", num: 1, title: "玩偶退回或弄丢了，钱和玩偶去哪？" },
    { id: "issue-02", num: 2, title: "免费看照片的小粉丝，腻了怎么办？" },
    { id: "issue-03", num: 3, title: "有免费袋子没毛线，第一单怎么钩？" },
    { id: "issue-04", num: 4, title: "第一天盖整座游乐场，小木屋住不进" },
    { id: "issue-05", num: 5, title: "门外等简单单的 70% 阿姨，其实等不到" },
    { id: "issue-06", num: 6, title: "两个还没打电话谈妥的魔法桥墩" },
    { id: "issue-07", num: 7, title: "后厨 25 条规矩很全，可账本和客流没填数" },
    { id: "issue-08", num: 8, title: "领完免费线又退货，毛线罐变 -1 团" },
    { id: "issue-09", num: 9, title: "程序里还藏着 5 只旧规矩的小虫子" },
  ];

  const STANCES = [
    { key: "adopt", label: "按建议办" },
    { key: "custom", label: "我有新想法" },
    { key: "defer", label: "继续延后讨论" },
  ];

  const STANCE_LABEL = {
    adopt: "按建议办",
    custom: "我有新想法",
    defer: "继续延后讨论",
  };

  function readLocalNotes() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeLocalNotes(notes) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
    } catch {
      // ignore private browsing quota errors
    }
  }

  function mergeNotes(localMap, serverMap) {
    const merged = Object.assign({}, localMap);
    Object.keys(serverMap || {}).forEach((k) => {
      const s = serverMap[k];
      const l = merged[k];
      if (!l || (s && (s.updatedAt || 0) >= (l.updatedAt || 0))) {
        merged[k] = s;
      }
    });
    return merged;
  }

  async function fetchServerNotes() {
    if (window.location.protocol === "file:") return null;
    try {
      const resp = await fetch(API_URL, { cache: "no-store" });
      if (!resp.ok) return null;
      const data = await resp.json();
      return data && data.ok && data.notes ? data.notes : null;
    } catch {
      return null;
    }
  }

  async function pushNoteToServer(issueId, stance, text) {
    if (window.location.protocol === "file:") return false;
    try {
      const resp = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ issueId, stance, text }),
      });
      if (!resp.ok) return false;
      const data = await resp.json();
      if (data && data.ok && data.notes) {
        writeLocalNotes(data.notes);
      }
      return Boolean(data && data.ok);
    } catch {
      return false;
    }
  }

  function copyTextCompat(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  function autoResize(el) {
    el.style.height = "auto";
    el.style.height = Math.max(114, el.scrollHeight) + "px";
  }

  function formatSingleMarkdown(meta, entry) {
    const stanceText = entry && entry.stance ? "【" + (STANCE_LABEL[entry.stance] || entry.stance) + "】" : "";
    const body = entry && entry.text ? entry.text.trim() : "（暂未填写）";
    return "问题 " + meta.num + "：" + meta.title + "\n" + (stanceText ? stanceText + " " : "") + body;
  }

  function formatAllMarkdown(notes) {
    const lines = ["# 无限天真 · 9 个问题反馈记录", ""];
    ISSUE_META.forEach((meta) => {
      const entry = notes[meta.id];
      if (!entry || (!entry.text?.trim() && !entry.stance)) return;
      lines.push("## 问题 " + meta.num + "：" + meta.title);
      if (entry.stance) {
        lines.push("- 态度：" + (STANCE_LABEL[entry.stance] || entry.stance));
      }
      if (entry.text && entry.text.trim()) {
        lines.push("- 想法：" + entry.text.trim());
      }
      lines.push("");
    });
    return lines.length <= 2 ? "当前还没有填写任何问题想法。" : lines.join("\n").trim();
  }

  /* 1. 单个问题页：渲染输入框 */
  async function mountIssueNote(mountEl) {
    const issueId = mountEl.dataset.issue;
    const meta = ISSUE_META.find((m) => m.id === issueId) || { id: issueId, num: "?", title: document.title };
    const placeholder = mountEl.dataset.placeholder || "在这里写下你的想法、拍板决定，或想怎么调整...";

    mountEl.className = "note-box";
    mountEl.innerHTML =
      '<div class="note-head">' +
      '  <div class="note-title-wrap">' +
      '    <span class="note-dot" aria-hidden="true"></span>' +
      '    <h2 class="note-heading">写下你的想法或决定</h2>' +
      "  </div>" +
      '  <span class="note-status" id="noteStatus">正在同步...</span>' +
      "</div>" +
      '<div class="stance-row" role="group" aria-label="快捷表态（可选）">' +
      STANCES.map(
        (s) =>
          '<button type="button" class="stance-pill" data-stance="' +
          s.key +
          '">' +
          s.label +
          "</button>",
      ).join("") +
      "</div>" +
      '<textarea id="noteInput" class="note-textarea" rows="4" placeholder="' +
      placeholder.replace(/"/g, "&quot;") +
      '"></textarea>' +
      '<div class="note-footer">' +
      '  <span class="note-hint">输入即自动保存，手机和电脑同网自动同步。</span>' +
      '  <div class="note-actions">' +
      '    <button type="button" class="note-action-btn" id="btnCopyOne">复制本题</button>' +
      '    <a class="note-action-btn note-action-link" href="./index.html#notesSummary">看全部汇总</a>' +
      "  </div>" +
      "</div>";

    const textarea = mountEl.querySelector("#noteInput");
    const statusEl = mountEl.querySelector("#noteStatus");
    const copyBtn = mountEl.querySelector("#btnCopyOne");
    const stanceBtns = Array.from(mountEl.querySelectorAll(".stance-pill"));

    let currentStance = "";
    let saveTimer = null;
    let dirty = false;

    function updateStanceUI() {
      stanceBtns.forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.stance === currentStance);
      });
    }

    function setStatus(text, kind) {
      statusEl.textContent = text;
      statusEl.className = "note-status" + (kind ? " " + kind : "");
    }

    async function flushSave() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      const text = textarea.value;
      const localMap = readLocalNotes();
      if (!text.trim() && !currentStance) {
        delete localMap[issueId];
      } else {
        localMap[issueId] = { stance: currentStance, text, updatedAt: Date.now() };
      }
      writeLocalNotes(localMap);
      dirty = false;

      setStatus("正在保存...", "saving");
      const synced = await pushNoteToServer(issueId, currentStance, text);
      if (synced) {
        setStatus("已同步保存 ✓", "saved");
      } else {
        setStatus("已暂存本浏览器 ✓", "local");
      }
    }

    function scheduleSave() {
      dirty = true;
      setStatus("输入中...", "saving");
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        flushSave();
      }, 360);
    }

    // 初始加载（本机服务 + localStorage 合并）
    const localInit = readLocalNotes();
    const serverInit = await fetchServerNotes();
    const merged = mergeNotes(localInit, serverInit || {});
    writeLocalNotes(merged);
    const existing = merged[issueId];
    if (existing) {
      currentStance = existing.stance || "";
      textarea.value = existing.text || "";
      updateStanceUI();
      autoResize(textarea);
      setStatus(serverInit ? "已同步读取 ✓" : "已从本地读取", serverInit ? "saved" : "local");
    } else {
      setStatus(serverInit ? "随时输入自动保存" : "离线自动暂存", "");
    }

    stanceBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.stance;
        currentStance = currentStance === key ? "" : key;
        updateStanceUI();
        flushSave();
      });
    });

    textarea.addEventListener("input", () => {
      autoResize(textarea);
      scheduleSave();
    });

    textarea.addEventListener("blur", () => {
      if (dirty) flushSave();
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && dirty) {
        const payload = JSON.stringify({ issueId, stance: currentStance, text: textarea.value });
        if (navigator.sendBeacon && window.location.protocol !== "file:") {
          navigator.sendBeacon(API_URL, new Blob([payload], { type: "application/json" }));
        }
        flushSave();
      }
    });

    copyBtn.addEventListener("click", async () => {
      const ok = await copyTextCompat(
        formatSingleMarkdown(meta, { stance: currentStance, text: textarea.value }),
      );
      copyBtn.textContent = ok ? "已复制 ✓" : "请手动长按复制";
      setTimeout(() => {
        copyBtn.textContent = "复制本题";
      }, 1800);
    });
  }

  /* 2. 总目录页：卡片回显填写进度 + 底部 9 题汇总复制 */
  async function mountIndexSummary(summaryEl) {
    const localInit = readLocalNotes();
    const serverInit = await fetchServerNotes();
    const notes = mergeNotes(localInit, serverInit || {});
    writeLocalNotes(notes);

    let filledCount = 0;

    // 给目录 9 张卡片挂载已填状态与一行摘要
    document.querySelectorAll(".index-card").forEach((card) => {
      const href = card.getAttribute("href") || "";
      const match = href.match(/(issue-0[1-9])\.html/);
      if (!match) return;
      const id = match[1];
      const entry = notes[id];
      const hasContent = Boolean(entry && (entry.text?.trim() || entry.stance));
      if (!hasContent) return;
      filledCount += 1;

      const preview = document.createElement("div");
      preview.className = "card-note-preview";
      const stanceTag = entry.stance ? "【" + (STANCE_LABEL[entry.stance] || entry.stance) + "】" : "";
      const snippet = (entry.text || "").trim().replace(/\s+/g, " ");
      preview.textContent = "已记：" + stanceTag + (snippet ? snippet.slice(0, 38) + (snippet.length > 38 ? "..." : "") : "");
      card.appendChild(preview);
    });

    summaryEl.className = "summary-box";
    summaryEl.id = "notesSummary";
    const summaryText = formatAllMarkdown(notes);

    summaryEl.innerHTML =
      '<div class="note-head">' +
      '  <div class="note-title-wrap">' +
      '    <span class="note-dot" aria-hidden="true"></span>' +
      '    <h2 class="note-heading">我的 9 题想法汇总（已填 ' +
      filledCount +
      " / 9）</h2>" +
      "  </div>" +
      '  <button type="button" class="stage-btn active" id="btnCopyAll">一键复制全部想法</button>' +
      "</div>" +
      '<p class="summary-sub">你在每一页里写下的决定都会自动同步保存在本机 <code>docs/review/issues-visual/notes.json</code>，写完后直接告诉我「读一下我的笔记」或点按钮复制发给我即可。</p>' +
      '<pre class="summary-pre" id="summaryPre"></pre>';

    summaryEl.querySelector("#summaryPre").textContent = summaryText;

    const btnCopyAll = summaryEl.querySelector("#btnCopyAll");
    btnCopyAll.addEventListener("click", async () => {
      const ok = await copyTextCompat(summaryText);
      btnCopyAll.textContent = ok ? "已复制全部 ✓" : "请长按下方文字复制";
      setTimeout(() => {
        btnCopyAll.textContent = "一键复制全部想法";
      }, 2000);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    const issueMount = document.getElementById("issueNoteMount");
    if (issueMount) {
      mountIssueNote(issueMount);
    }
    const summaryMount = document.getElementById("notesSummaryMount");
    if (summaryMount) {
      mountIndexSummary(summaryMount);
    }
  });
})();
