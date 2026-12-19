import { evalInPage } from "./pageCommon.ts";

export function evalDryRunResetOnlinePost(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `async ({ loc }) => {
    ${domHelpersJs}
    const drawer = findDrawer(loc.drawerContainer);
    if (drawer) {
      const closeBtn = drawer.querySelector("button[aria-label='Close'], [class*='drawer-close'], [class*='modal-close']") || [...drawer.querySelectorAll("button")].find((b) => isVis(b) && /^(?:取\\s*消|关\\s*闭)$/.test(norm(b)));
      if (closeBtn) closeBtn.click();
    }
    await sleepIn(300);
    const searchEl = findOrderInput(loc);
    if (searchEl && "value" in searchEl) setNative(searchEl, "");
    for (const cb of document.querySelectorAll("tbody input[type='checkbox']:checked")) if (isVis(cb)) cb.click();
  }`,
    argExpr,
  );
}

export function evalHighlightConfirmButton(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ loc }) => {
    ${domHelpersJs}
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...document.querySelectorAll("button")].find((b) => isVis(b) && re.test(norm(b, true)));
    if (btn) { btn.scrollIntoView({ block: "center" }); btn.style.outline = "3px solid #d96b43"; btn.style.boxShadow = "0 0 0 6px rgba(217, 107, 67, 0.28)"; }
  }`,
    argExpr,
  );
}

export function evalClickSubmitOrderButton(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ loc }) => {
    ${domHelpersJs}
    const drawer = findDrawer(loc.drawerContainer) || document;
    const re = new RegExp(loc.submitButtonRegex || "^(?:寄件并发货|确认寄件并发货|立即下单)(?:[（(]\\\\d+[）)])?$");
    const btn = [...drawer.querySelectorAll("button, [role='button']")].find((b) => isVis(b) && !isDisabled(b) && re.test(norm(b, true)));
    if (!btn) return { clicked: false };
    btn.click(); return { clicked: true, label: norm(btn) };
  }`,
    argExpr,
  );
}

export function evalProbeSubmitOutcome(
  domHelpersJs: string,
  loginUrlReSource: string,
  authErrReSource: string,
  captchaErrReSource: string,
  argExpr: string,
): string {
  return evalInPage(
    `({ loc, targetIds, parentMap }) => {
        ${domHelpersJs}
        if (${loginUrlReSource}.test(String(location.href || ""))) {
          return { state: "auth", reason: "AUTH_EXPIRED: 下单等待期间页面跳转至登录页" };
        }
        if (isVcDomActive()) {
          return { state: "captcha", reason: "CAPTCHA_REQUIRED: 下单等待期间抖店弹出安全验证" };
        }
        const drawer = findDrawer(loc.drawerContainer);
        for (const m of document.querySelectorAll("[role='alert'], [role='status'], [class*='-message'], [class*='-notification'], [class*='-modal-content']")) {
          if (!isVis(m) || (drawer && (m === drawer || m.contains(drawer)))) continue;
          const t = norm(m);
          if (${authErrReSource}.test(t)) return { state: "auth", reason: "AUTH_EXPIRED: " + t.slice(0, 100) };
          if (${captchaErrReSource}.test(t)) return { state: "captcha", reason: "CAPTCHA_REQUIRED: " + t.slice(0, 100) };
          if (/(?:失败\\s*[1-9]\\d*\\s*单|部分失败|下单失败|寄件失败)/.test(t)) return { state: /成功\\s*[1-9]\\d*\\s*单/.test(t) ? "partial" : "ambiguous", reason: t.slice(0, 120) };
          if (/余额不足|欠费|超区|无法下单/.test(t)) return { state: "ambiguous", reason: t.slice(0, 100) };
        }
        const toast = [...document.querySelectorAll("[class*='-message-success'], [class*='-notification'], [role='status']")].find((el) => isVis(el) && /寄件成功|下单成功|发货成功|预约成功/.test(norm(el)));
        if (toast) return { state: "ok", text: norm(toast) };
        if (!drawer && targetIds.length > 0) {
          const isLoading = [...document.querySelectorAll("[class*='spin-spinning'], [class*='loading'], [class*='skeleton'], [aria-busy='true']")].some(isVis);
          const visRows = [...document.querySelectorAll("tbody tr")].filter((tr) => isVis(tr) && norm(tr).length > 0 && !/暂无数据|无数据/.test(norm(tr)));
          const hasExplicitEmptyState = [...document.querySelectorAll("[class*='-empty'], [class*='empty-description'], tbody td")].some((el) => isVis(el) && /暂无数据|没有找到|无数据|空列表/.test(norm(el)));
          if (!isLoading && (hasExplicitEmptyState || visRows.length > 0)) {
            const seenBodyIds = new Set(extractIds(document.body?.innerText || ""));
            if (targetIds.every((id) => !seenBodyIds.has(id) && !seenBodyIds.has(id.replace(/_\\d+$/, "")) && !(parentMap?.[id] && seenBodyIds.has(String(parentMap[id]).trim())))) {
              return { state: "ok", text: "抽屉已关闭且目标单已移出待寄件" };
            }
          }
        }
        return null;
      }`,
    argExpr,
  );
}

export function evalScrapeShippedWaybills(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `async ({ loc, targetIds, parentMap, cancelledReSrc }) => {
        ${domHelpersJs}
        const cancelledRe = new RegExp(cancelledReSrc), tab = findTab(new RegExp("^" + (loc.shippedTabText || "已寄件")));
        if (tab) { tab.click(); await sleepIn(700); }
        const foundTracks = [], rows = [];
        const matchTokens = [...new Set(targetIds.flatMap((id) => [id, id.replace(/_\\d+$/, ""), String(parentMap?.[id] || "").trim()].filter(Boolean)))];
        const targetTokenSet = new Set(matchTokens);
        for (const tr of document.querySelectorAll("tbody tr")) {
          const t = isVis(tr) ? (tr.textContent || "") : "";
          const rk = (tr.getAttribute("data-row-key") || "").trim();
          if (!t || cancelledRe.test(t) || !matchTokens.some((tok) => t.includes(tok) || rk === tok)) continue;
          const rowIds = [...new Set([...(/^\\d{18,22}$/.test(rk) ? [rk] : []), ...extractIds(t)])];
          const rowTracks = [];
          for (const m of t.matchAll(/\\b((?:SF|JT|YT|ZT|YD|JD[A-Z]{0,2}|STO|EMS|DPK)?\\d{10,18})\\b/gi)) {
            if (!/^1[3-9]\\d{9}$/.test(m[1]) && !/^1[6-9]\\d{11}$/.test(m[1]) && !targetTokenSet.has(m[1])) {
              foundTracks.push(m[1]);
              rowTracks.push(m[1]);
            }
          }
          if (rowTracks.length > 0) {
            const carrierCode = normCarrier(t) || undefined;
            rows.push({ orderIds: rowIds, trackingNos: [...new Set(rowTracks)], ...(carrierCode ? { carrierCode } : {}) });
          }
        }
        ensurePendingTab();
        return { tracks: [...new Set(foundTracks)], rows };
      }`,
    argExpr,
  );
}
