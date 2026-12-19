import { evalInPage } from "./pageCommon.ts";

export function evalSwitchPageSize(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `async ({ curSize, targetMax }) => {
    ${domHelpersJs}
    const changer = [...document.querySelectorAll("[class*='pagination-options-size-changer'], [class*='page-size'], [class*='size-changer']")].find(isVis);
    if (!changer) return 0;
    changer.scrollIntoView({ block: "center" }); await sleepIn(150);
    changer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); changer.click(); await sleepIn(320);
    const opts = [...document.querySelectorAll("[class*='-select-item-option'], [role='option'], li[class*='option']")].filter(isVis)
      .map((el) => ({ el, size: Number((el.textContent || "").match(/(\\d+)\\s*条\\/页/)?.[1] || 0) }))
      .filter((x) => x.size > curSize && x.size <= targetMax).sort((a, b) => b.size - a.size);
    if (!opts[0]) { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return 0; }
    opts[0].el.click(); return opts[0].size;
  }`,
    argExpr,
  );
}

export function evalClickNextPage(domHelpersJs: string, loginUrlReSource: string): string {
  return evalInPage(`() => {
        ${domHelpersJs}
        if (${loginUrlReSource}.test(String(location.href || ""))) return { clicked: false, authRedirected: true, captchaDetected: false };
        if (isVcDomActive()) return { clicked: false, authRedirected: false, captchaDetected: true };
        for (const sel of ["li.ecom-g-pagination-next", "li.aurora-pagination-next", "li.ant-pagination-next", "button.btn-next", "[class*='pagination-next']", "button[aria-label*='下一页']"]) {
          for (const el of document.querySelectorAll(sel)) {
            if (!isVis(el) || isDisabled(el)) continue;
            const inner = el.querySelector("button, a");
            if (inner && isDisabled(inner)) continue;
            (inner || el).click(); return { clicked: true, authRedirected: false, captchaDetected: false };
          }
        }
        const txtBtn = [...document.querySelectorAll("button, li, a")].find((el) => isVis(el) && !isDisabled(el) && norm(el, true) === "下一页");
        if (txtBtn) { txtBtn.click(); return { clicked: true, authRedirected: false, captchaDetected: false }; }
        return { clicked: false, authRedirected: false, captchaDetected: false };
      }`);
}

export function evalProbeOnlinePostDom(domHelpersJs: string, argExpr: string): string {
  return evalInPage(
    `({ loc }) => {
  ${domHelpersJs}
  const risk = checkPageRiskDom();
  const captchaDetected = Boolean(risk.captchaDetected || isVcDomActive());
  const authRedirected = Boolean(risk.authRedirected);
  const foundSelectors = [], missingSelectors = [], check = (name, ok) => (ok ? foundSelectors : missingSelectors).push(name);
  check("orderSearchInput", isVis(findOrderInput(loc)));
  check("searchButton", Boolean([...document.querySelectorAll("button")].find((b) => isVis(b) && norm(b).includes(loc.searchButtonText || "查询"))));
  check("shippedTab", Boolean(findTab(new RegExp(loc.shippedTabText || "已寄件"))));
  check("ordersTable", isVis(document.querySelector("table, tbody, [class*='table']")));
  const visibleRowCount = [...document.querySelectorAll("tbody tr")].filter(isVis).length;
  if ([...document.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && norm(el).includes(loc.openDrawerButtonText || "发起寄件"))) foundSelectors.push("openDrawerButton");
  else if (visibleRowCount > 0) missingSelectors.push("openDrawerButton");
  return { authRedirected, captchaDetected, foundSelectors, missingSelectors, visibleRowCount };
}`,
    argExpr,
  );
}
