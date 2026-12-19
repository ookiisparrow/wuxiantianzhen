import type { InPageDomHelpersRuntime, InPageLocator } from "./domHelpers.ts";
import { evalInPageWithPreamble } from "./pageCommon.ts";

declare const sleepIn: InPageDomHelpersRuntime["sleepIn"];
declare const isVis: InPageDomHelpersRuntime["isVis"];
declare const norm: InPageDomHelpersRuntime["norm"];
declare const isDisabled: InPageDomHelpersRuntime["isDisabled"];
declare const findOrderInput: InPageDomHelpersRuntime["findOrderInput"];
declare const findTab: InPageDomHelpersRuntime["findTab"];
declare const isVcDomActive: InPageDomHelpersRuntime["isVcDomActive"];
declare const checkPageRiskDom: InPageDomHelpersRuntime["checkPageRiskDom"];
declare const __loginUrlReLit: string;

export function evalSwitchPageSize(domHelpersJs: string, argExpr: string): string {
  const switchPageSize: (arg: { curSize: number; targetMax: number }) => Promise<number> = async ({ curSize, targetMax }) => {
    const isClickable = (el: Element | null | undefined): el is HTMLElement =>
      Boolean(el && ((typeof HTMLElement !== "undefined" && el instanceof HTMLElement) || "click" in el));
    const changer = [...document.querySelectorAll("[class*='pagination-options-size-changer'], [class*='page-size'], [class*='size-changer']")].find(isVis);
    if (!isClickable(changer)) return 0;
    changer.scrollIntoView({ block: "center" });
    await sleepIn(150);
    changer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    changer.click();
    await sleepIn(320);
    const opts = [...document.querySelectorAll("[class*='-select-item-option'], [role='option'], li[class*='option']")]
      .filter(isVis)
      .map((el) => ({ el, size: Number((el.textContent || "").match(/(\d+)\s*条\/页/)?.[1] || 0) }))
      .filter((x) => x.size > curSize && x.size <= targetMax)
      .sort((a, b) => b.size - a.size);
    const target = opts[0];
    if (!target || !isClickable(target.el)) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return 0;
    }
    target.el.click();
    return target.size;
  };
  return evalInPageWithPreamble(domHelpersJs, switchPageSize, argExpr);
}

export function evalClickNextPage(domHelpersJs: string, loginUrlReSource: string): string {
  const preamble = `${domHelpersJs}\nconst __loginUrlReLit = ${JSON.stringify(loginUrlReSource)};`;
  const clickNextPage: () => { clicked: boolean; authRedirected: boolean; captchaDetected: boolean } = () => {
    const isClickable = (el: Element | null | undefined): el is HTMLElement =>
      Boolean(el && ((typeof HTMLElement !== "undefined" && el instanceof HTMLElement) || "click" in el));
    const slash = __loginUrlReLit.lastIndexOf("/");
    const loginUrlRe = slash > 0 && __loginUrlReLit.startsWith("/")
      ? new RegExp(__loginUrlReLit.slice(1, slash), __loginUrlReLit.slice(slash + 1))
      : new RegExp(__loginUrlReLit);
    if (loginUrlRe.test(String(location.href || ""))) {
      return { clicked: false, authRedirected: true, captchaDetected: false };
    }
    if (isVcDomActive()) {
      return { clicked: false, authRedirected: false, captchaDetected: true };
    }
    for (const sel of [
      "li.ecom-g-pagination-next",
      "li.aurora-pagination-next",
      "li.ant-pagination-next",
      "button.btn-next",
      "[class*='pagination-next']",
      "button[aria-label*='下一页']",
    ]) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVis(el) || isDisabled(el)) continue;
        const inner = el.querySelector("button, a");
        if (inner && isDisabled(inner)) continue;
        const clickTarget = inner || el;
        if (isClickable(clickTarget)) {
          clickTarget.click();
          return { clicked: true, authRedirected: false, captchaDetected: false };
        }
      }
    }
    const txtBtn = [...document.querySelectorAll("button, li, a")].find(
      (el) => isVis(el) && !isDisabled(el) && norm(el, true) === "下一页",
    );
    if (isClickable(txtBtn)) {
      txtBtn.click();
      return { clicked: true, authRedirected: false, captchaDetected: false };
    }
    return { clicked: false, authRedirected: false, captchaDetected: false };
  };
  return evalInPageWithPreamble(preamble, clickNextPage);
}

export function evalProbeOnlinePostDom(domHelpersJs: string, argExpr: string): string {
  const probeOnlinePostDom: (arg: { loc: InPageLocator }) => {
    authRedirected: boolean;
    captchaDetected: boolean;
    foundSelectors: string[];
    missingSelectors: string[];
    visibleRowCount: number;
  } = ({ loc }) => {
    const risk = checkPageRiskDom();
    const captchaDetected = Boolean(risk.captchaDetected || isVcDomActive());
    const authRedirected = Boolean(risk.authRedirected);
    const foundSelectors: string[] = [];
    const missingSelectors: string[] = [];
    const check = (name: string, ok: boolean): void => {
      (ok ? foundSelectors : missingSelectors).push(name);
    };
    check("orderSearchInput", isVis(findOrderInput(loc)));
    check("searchButton", Boolean([...document.querySelectorAll("button")].find((b) => isVis(b) && norm(b).includes(loc.searchButtonText || "查询"))));
    check("shippedTab", Boolean(findTab(new RegExp(loc.shippedTabText || "已寄件"))));
    check("ordersTable", isVis(document.querySelector("table, tbody, [class*='table']")));
    const visibleRowCount = [...document.querySelectorAll("tbody tr")].filter(isVis).length;
    if ([...document.querySelectorAll("button, a, [role='button']")].find((el) => isVis(el) && norm(el).includes(loc.openDrawerButtonText || "发起寄件"))) {
      foundSelectors.push("openDrawerButton");
    } else if (visibleRowCount > 0) {
      missingSelectors.push("openDrawerButton");
    }
    return { authRedirected, captchaDetected, foundSelectors, missingSelectors, visibleRowCount };
  };
  return evalInPageWithPreamble(domHelpersJs, probeOnlinePostDom, argExpr);
}
